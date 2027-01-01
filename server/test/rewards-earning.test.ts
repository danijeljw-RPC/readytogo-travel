import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  acceptRevision, applyRetrievedStatus, beginBooking, beginPayment, type Checkout, type CheckoutOffer, createCheckout, currentRevision, type Product, recordBooking, recordCancellation, recordPayment,
} from "../src/booking/checkout.ts";
import type { BookingSegment } from "../src/booking/suppliers.ts";
import { loadCheckout, saveCheckout } from "../src/booking/store.ts";
import { declineCancellation, markOf } from "../src/booking/unfinished-cancellations.ts";
import type { Trip } from "../src/booking/versions.ts";
import { getBooking } from "../src/booking/views.ts";
import { issueCoupon } from "../src/coupons/coupons.ts";
import { changeCase, openCase } from "../src/booking/cases.ts";
import { runJobs } from "../src/jobs.ts";
import { checkAwards } from "../src/rewards/check.ts";
import { awardPoints, endOfTrip, settlePoints } from "../src/rewards/earn.ts";
import { bases, type EarningChoices, type EarningSettingsInput, proposed, publishEarningSettings, roundings } from "../src/rewards/earning-settings.ts";
import { addEntry, adjust, balanceOf } from "../src/rewards/ledger.ts";
import { join, leave } from "../src/rewards/members.ts";
import { publishRule, publishTerms, publishValue, setRunning } from "../src/rewards/settings.ts";
import type { Db } from "../src/lib/db.ts";
import { sweepRetention } from "../src/retention/sweep.ts";
import type { OfferFacts } from "../src/search/facts.ts";
import type { FlightSegment } from "../src/search/flights.ts";
import type { Breakdown } from "../src/search/price.ts";
import { DUFFEL } from "../src/suppliers/duffel.ts";
import { LITEAPI } from "../src/suppliers/liteapi.ts";
import { lockWaits } from "./database.ts";
import { MemoryFiles } from "./files.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { startJourney } from "./journey.ts";
import { recording } from "./supplier-stub.ts";

vi.spyOn(console, "warn").mockImplementation(() => {});

const flightTo = (destination: string, departure: string, arrival: string): FlightSegment =>
  ({ origin: "SYD", destination, departure, arrival, marketingCarrier: "ZZ", operatingCarrier: "ZZ", flightNumber: "0605" });
const stayFacts: OfferFacts = { product: "Hotel", property: "Novotel", room: "Queen", checkIn: "2027-02-11", checkOut: "2027-02-13", terms: "Room only." };
const flightFacts: OfferFacts = {
  product: "Flight", carrier: "Example", terms: "Basic fare.",
  ways: [[flightTo("AVV", "2027-02-11T08:10:00+11:00", "2027-02-11T09:40:00+11:00")]],
};

interface Order { products?: Product[]; price?: number; currency?: string; at?: Date; isCollected?: boolean; provider?: string; facts?: OfferFacts | null; breakdown?: Breakdown | null }
/** A booking that was paid at that moment and confirmed, as the checkout's own rules make it. */
const paidCheckout = (customerId: string, order: Order = {}): Checkout => {
  const { products = ["Hotel"], price = 1_000, currency = "AUD", at = new Date("2026-12-28T08:00:00.000Z"), isCollected = true, provider = LITEAPI, facts, breakdown = null } = order;
  const offers = products.map((product): CheckoutOffer => ({
    product, offerId: `${product}-${randomUUID()}`, providerBinding: `${provider}:${product}`, productDetail: product, minimumTotal: price, breakdown, currency,
    facts: facts === undefined ? (product === "Hotel" ? stayFacts : flightFacts) : facts,
    termsHash: "terms", providerRevision: "r1", expiresAt: new Date(at.getTime() + 3_600_000).toISOString(),
  }));
  const travellers = offers.map(({ offerId }) => ({
    offerId, travellerId: randomUUID(), givenName: "Ari", familyName: "Taylor", isMinor: false, guardianAuthorityConfirmedAt: null, ageAtTravel: null, roomNumber: null, isLead: false,
  }));
  const created = createCheckout({ customerId, tripId: randomUUID(), locale: "en-AU" }, offers, travellers, at);
  if (!created.ok) throw new Error(created.code);
  const { checkout } = created;
  const { number, total, transactionCurrency, termsHash } = currentRevision(checkout);
  const steps = [
    acceptRevision(checkout, { revisionNumber: number, acceptedTotal: total, currency: transactionCurrency, termsHash, policyVersion: "checkout-v1" }, at),
    beginPayment(checkout, `payment-${checkout.id}`, isCollected, at),
    recordPayment(checkout, { status: "Captured", returnReference: `return-${checkout.id}`, errorCode: null }, at),
    beginBooking(checkout, at),
    ...checkout.components.map(({ id }) => recordBooking(checkout, id, { status: "Confirmed", reference: `booking-${id}`, errorCode: null }, at)),
  ];
  expect(steps.filter((code) => code !== null)).toEqual([]);
  return checkout;
};

describe("the end of a trip", () => {
  const segment = (scheduledDeparture: string, scheduledArrival: string): BookingSegment =>
    ({ identity: scheduledDeparture, marketingCarrier: "ZZ", flightNumber: "1", origin: "SYD", destination: "LAX", scheduledDeparture, scheduledArrival });
  const stay = (checkOut: string): Trip["hotel"] => ({ propertyName: "Novotel", checkIn: "2027-02-11", checkOut, room: "Queen", inclusions: [], cancellationPolicy: "None" });
  const trip = (change: Partial<Trip>): Trip => ({ confirmation: "x", hotel: null, flights: [], ...change });
  const end = (order: Order, latest: Trip | null = null, first = latest) => {
    const checkout = paidCheckout(randomUUID(), order);
    const componentId = checkout.components[0]!.id;
    checkout.trips = [{ componentId: randomUUID(), first: null, latest: trip({ hotel: stay("2029-01-01") }) }, { componentId, first, latest }];
    return endOfTrip(checkout, componentId);
  };
  const flown = (...ways: FlightSegment[][]): Order => ({ products: ["Flight"], facts: { ...flightFacts, ways } });

  it("is the check-out that was booked, until the supplier says another", () => {
    expect(end({})).toBe("2027-02-13");
    expect(end({}, trip({ hotel: stay("2027-02-10") }), trip({ hotel: stay("2027-02-13") }))).toBe("2027-02-10");
    expect(end({}, trip({ hotel: stay("2027-02-20") }))).toBe("2027-02-20");
    // A description without the stay says nothing about it.
    expect(end({}, trip({}))).toBe("2027-02-13");
  });

  it("is the local date of the last arrival, whatever the order", () => {
    // Leaves on the 12th and lands on the 11th, on the other side of the date line.
    const over = ["2027-02-12T00:30:00+13:00", "2027-02-11T14:30:00-10:00"] as const;
    const home = ["2027-02-20T22:00:00-08:00", "2027-02-22T06:30:00+11:00"] as const;
    expect(end(flown([flightTo("HNL", ...over)]))).toBe("2027-02-11");
    expect(end(flown([flightTo("SYD", ...home)], [flightTo("HNL", ...over)]))).toBe("2027-02-22");
    expect(end(flown([flightTo("HNL", ...over)]), trip({ flights: [segment(...home), segment(...over)] }))).toBe("2027-02-22");
    // The later moment has the earlier date.
    expect(end(flown([flightTo("AKL", "2027-02-11T10:00:00+13:00", "2027-02-12T01:00:00+13:00")], [flightTo("HNL", ...over)]))).toBe("2027-02-11");
  });

  it("is each booking's own", () => {
    const checkout = paidCheckout(randomUUID(), { products: ["Hotel", "Flight"] });
    expect(checkout.components.map(({ id }) => endOfTrip(checkout, id))).toEqual(["2027-02-13", "2027-02-11"]);
  });

  it("is not known without either", () => {
    expect(end({ facts: null })).toBeNull();
    expect(end({ facts: null }, trip({}))).toBeNull();
    expect(end({ products: ["Flight"], facts: { ...flightFacts, ways: [] } as OfferFacts })).toBeNull();
  });
});

const minute = 60_000;
const launchedAt = new Date("2026-12-28T08:00:00.123Z");
const after = (minutes: number, from = launchedAt) => new Date(from.getTime() + minutes * minute);

describe("points for bookings", () => {
  const database = useDatabase();
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  let now = launchedAt;
  const services = { get db() { return database.db; }, now: () => now, rewardsEnabled: true };
  const failures = () => errors.mock.calls.map(([line]) => JSON.parse(line as string));

  const rule = (percentage: number | null, change: Partial<Parameters<typeof publishRule>[2]> = {}) =>
    publishRule(services, "staff-1", { product: "Hotel", provider: null, percentage, maximumPoints: null, startsAt: null, reason: "Test", ...change }, randomUUID());
  const value = (pointsPerAud: number) => publishValue(services, "staff-1", { pointsPerAud, reason: "Test" }, randomUUID());
  const run = (isRunning: boolean) => setRunning(services, "staff-1", { isRunning, reason: "Test" }, randomUUID());
  const launch = async () => {
    await rule(2);
    await rule(0.5, { product: "Flight" });
    await value(100);
    await publishTerms(services, "staff-1", { body: "Terms", reason: "Test" }, randomUUID());
    expect(await run(true)).toMatchObject({ ok: true });
  };
  beforeEach(async () => {
    errors.mockClear();
    now = launchedAt;
    await database.db.run(`truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.coupons,
      booking.operational_cases, booking.notification_outbox, booking.booking_versions, rewards.programme_changes, rewards.point_values, rewards.terms, rewards.full_looks, rewards.award_checks,
      rewards.earning_rules, rewards.earning_settings, rewards.members cascade`);
    await launch();
  });

  const addCustomer = async () => {
    const id = randomUUID();
    await database.db.run(
      `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
       values ($1, $2, 'Active', 'en-AU', 'AUD', $3, 'x', $3, $3)`, [id, randomUUID(), now]);
    return id;
  };
  const addMember = async () => {
    const id = await addCustomer();
    expect(await join(services, id, 1)).toEqual({ ok: true });
    return id;
  };
  const addMemberAt = async (at: Date) => {
    const [id, before] = [await addCustomer(), now];
    now = at;
    await join(services, id, 1);
    now = before;
    return id;
  };
  /** As a supplier's answer or the customer changes it, saved by the checkout's own code. */
  const change = async (checkoutId: string, to: "Cancelled" | "Confirmed", db: Db = database.db) => {
    const checkout = (await loadCheckout(db, checkoutId))!;
    if (to === "Cancelled") recordCancellation(checkout, checkout.components[0]!, now);
    else applyRetrievedStatus(checkout, checkout.components[0]!, to, now);
    await saveCheckout(db, checkout);
  };
  const book = async (customerId: string, order: Order = {}) => {
    const checkout = paidCheckout(customerId, { at: now, ...order });
    await saveCheckout(database.db, checkout);
    return checkout;
  };
  const awards = () => database.db.query<{ id: number; componentId: string; outcome: string; ruleId: number | null; valueId: number | null; paid: number; points: number } & Record<"settingsId" | "price" | "taxes" | "fees" | "coupon" | "counted", number | null>>(
    `select id, component_booking_id as "componentId", outcome, rule_id as "ruleId", value_id as "valueId", paid, points, settings_id as "settingsId", price, taxes, fees, coupon, counted from rewards.awards order by id`);
  const entries = (customerId: string) => database.db.query<{ kind: string; pending: number; available: number; dedupeKey: string }>(
    `select kind, pending, available, dedupe_key as "dedupeKey" from rewards.entries where customer_id = $1 order by number`, [customerId]);
  const balance = (customerId: string) => balanceOf(database.db, customerId);
  const none = { available: 0, pending: 0, reserved: 0 };
  /** Asked on the connection that holds the lock, because the others may all be in use. */
  const waitingOnLocks = (tx: Db, count: number) => vi.waitFor(async () => {
    expect(await lockWaits(tx)).toHaveLength(count);
  });
  /** Runs `work` while this row is locked, and lets go once this many wait. */
  const whileLocked = async (table: string, column: string, id: unknown, waiting: number, work: () => Promise<unknown>[], then: (tx: Db) => Promise<unknown> = async () => {}) => {
    let all: Promise<unknown>[] = [];
    await database.db.transaction(async (tx) => {
      await tx.run(`select 1 from ${table} where ${column} = $1 for update`, [id]);
      all = work();
      await waitingOnLocks(tx, waiting);
      await then(tx);
    });
    await Promise.all(all);
  };
  /** Every write of an entry or award for this booking fails. */
  const breakBooking = async (table: "entries" | "awards", componentIds: string[]) => {
    await database.db.run(`create or replace function pg_temp_fail() returns trigger language plpgsql as $$ begin
      raise exception 'customer %', new.customer_id using errcode = '23514', detail = new.customer_id, hint = new.customer_id, constraint = 'broken_check', table = 'broken';
    end; $$`);
    await database.db.run(`create trigger broken before insert on rewards.${table} for each row when (new.component_booking_id = any('{${componentIds.join(",")}}')) execute function pg_temp_fail()`);
  };
  const cause = { error: "error", code: "23514", constraint: "broken_check", table: "broken" };
  const mend = (table: "entries" | "awards") => database.db.run(`drop trigger if exists broken on rewards.${table}`);

  /** The same reply with another price, and without taxes. */
  const priced = (name: string, price: number) => JSON.parse(recording(name).replaceAll(/734\.81|119\.36/g, String(price)).replaceAll(/65\.49/g, "0"));
  /** A customer who books through the app, and the jobs that run each minute. */
  const start = async () => {
    const app = startJourney(database.db);
    app.advance(1);
    const customer = async () => (await database.db.one<{ id: string }>("select id from consumer.customers where subject = $1", [app.subject]))!.id;
    const answerHotel = (change: object = {}, price = 1_000) => {
      const { data } = priced("hotel-booking", price);
      for (const route of ["POST /v3.0/rates/book", "GET /v3.0/bookings/hotel-booking-1"]) app.supplier.reply(route, { data: { ...data, ...change } });
    };
    return {
      app, customer, answerHotel,
      jobs: (change: { rewardsEnabled?: boolean } = {}) => runJobs({ ...testServices(database.db), ...app.services, ...change }),
      join: async () => {
        await app.ok("PUT", "/me", { preferredLocale: "en-AU", adultConfirmed: true });
        await app.ok("POST", "/me/rewards/membership", { termsVersion: 1 });
      },
      bookHotel: async (price = 1_000) => {
        app.supplier.reply("POST /v3.0/hotels/rates", priced("hotel-rates", price));
        app.supplier.reply("POST /v3.0/rates/prebook", priced("hotel-prebook", price));
        answerHotel({}, price);
        app.supplier.paidAmount = price * 100;
        const checkout = await app.acceptOffer(true);
        await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
        expect(await app.get(checkout)).toMatchObject({ status: "Completed", payments: [{ status: "Captured", amount: price }] });
        return checkout;
      },
      goTo: (at: string) => app.advance((Date.parse(at) - app.services.now().getTime()) / minute),
      balance: async () => balance(await customer()),
    };
  };

  describe("earned", () => {
    it("are pending ten minutes after a hotel was paid", async () => {
      const guest = await start();
      await guest.join();
      const { componentId } = await guest.bookHotel();
      guest.app.advance(9);
      await guest.jobs();
      expect(await awards()).toEqual([]);
      guest.app.advance(1);
      await guest.jobs();
      expect(await awards()).toMatchObject([{ componentId, outcome: "Earned", paid: 1_000, points: 2_000 }]);
      const { id } = (await awards())[0]!;
      expect(await entries(await guest.customer())).toEqual([{ kind: "Pending", pending: 2_000, available: 0, dedupeKey: `award:${id}` }]);
      expect(await guest.balance()).toEqual({ ...none, pending: 2_000 });
      guest.app.advance(1);
      await guest.jobs();
      expect(await entries(await guest.customer())).toHaveLength(1);
      const { items } = await guest.app.ok("GET", "/me/rewards/activity");
      expect(items).toMatchObject([{ id: 1, kind: "Pending", points: 2_000, booking: { title: "Novotel Melbourne South Wharf" } }]);
      expect(failures()).toEqual([]);
    });

    it("count the cents that were paid after a coupon", async () => {
      const guest = await start();
      const { app } = guest;
      await guest.join();
      app.supplier.reply("POST /v3.0/hotels/rates", priced("hotel-rates", 1_000.55));
      app.supplier.reply("POST /vouchers", { voucher: { id: 115904 } });
      const issued = await issueCoupon(app.services, "staff-1", {
        customerId: null, benefit: { kind: "fixed_amount", value: 100.3 }, minimumSpend: 0, startsOn: "2026-12-01", endsOn: "2027-06-30", usageLimit: 1, budget: null,
        reason: "Test", terms: "One per stay.", checkoutId: null, supportTicketId: null,
      }, randomUUID());
      if (!issued.ok) throw new Error(issued.code);
      const checkout = await app.acceptOffer(true);
      await app.accept(await app.ok("PUT", `/checkouts/${checkout.id}/coupon`, { code: issued.coupon.code }));
      const { data } = priced("hotel-prebook", 1_000.55);
      app.supplier.reply("POST /v3.0/rates/prebook", { data: { ...data, sellingPriceToUser: 900.25, voucherTotalAmount: 100.3 } });
      app.supplier.paidAmount = 90_025;
      guest.answerHotel({}, 1_000.55);
      await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
      app.advance(10);
      await guest.jobs();
      expect(await awards()).toMatchObject([{ outcome: "Earned", price: 1_000.55, coupon: 100.3, paid: 900.25, counted: 900.25, points: 1_800.5 }]);
    });

    it("are pending for a flight", async () => {
      const guest = await start();
      const { app } = guest;
      await guest.join();
      app.supplier.reply("POST /v3.0/flights/rates", priced("flight-rates", 2));
      app.supplier.reply("POST /v3.0/flights/prebooks", priced("flight-prebook", 2));
      const booking = priced("flight-booking", 2);
      booking.data[0].booking.status = "CONFIRMED";
      for (const route of ["POST /v3.0/flights/bookings/", "GET /v3.0/flights/bookings/flight-booking-1"]) app.supplier.reply(route, booking);
      app.supplier.paidAmount = 200;
      const checkout = await app.acceptOffer(false);
      await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
      app.advance(10);
      await guest.jobs();
      expect(await awards()).toMatchObject([{ outcome: "Earned", paid: 2, points: 1 }]);
    });

    it("are none for somebody who joined after paying, however long ago", async () => {
      const guest = await start();
      await guest.bookHotel();
      guest.app.advance(5);
      await guest.join();
      for (const minutes of [5, 60, 24 * 60]) {
        guest.app.advance(minutes);
        await guest.jobs();
      }
      expect(await awards()).toMatchObject([{ outcome: "NotMember", points: 0 }]);
      expect(await guest.balance()).toEqual(none);
    });

    it("wait while the programme is switched off", async () => {
      const guest = await start();
      await guest.join();
      await guest.bookHotel();
      guest.app.advance(10);
      await guest.jobs({ rewardsEnabled: false });
      expect(await awards()).toEqual([]);
      await guest.jobs();
      expect(await awards()).toHaveLength(1);
    });

    /** Judges what was booked at 08:01, eleven minutes later. */
    const judged = async () => {
      now = after(12);
      await awardPoints(services);
      return (await awards()).map(({ outcome, points }) => [outcome, points]);
    };

    it("go by the moment the payment was opened", async () => {
      const [member, left, late] = [await addMember(), await addMember(), await addCustomer()];
      for (const [index, id] of [member, left, late].entries()) {
        now = after(1 + index / 60);
        await book(id);
      }
      now = after(2);
      await leave(services, left);
      await join(services, late, 1);
      await rule(50);
      await value(9_999);
      await run(false);
      expect(await judged()).toEqual([["Earned", 2_000], ["Earned", 2_000], ["NotMember", 0]]);
      expect((await awards())[2]).toMatchObject({ ruleId: (await awards())[0]!.ruleId, valueId: (await awards())[0]!.valueId, paid: 1_000 });
      expect(await entries(late)).toEqual([]);
    });

    it.each([
      ["NotRunning", {}, () => run(false)],
      ["NoRule", {}, () => rule(null)],
      ["NoRule", {}, () => rule(0)],
      ["NotAud", { currency: "NZD" }, async () => {}],
      ["TooSmall", { price: 0.04 }, () => rule(0.01)],
    ] as [string, Order, () => Promise<unknown>][])("are none, and are not judged again: %s %j", async (outcome, order, change) => {
      const customer = await addMember();
      await change();
      now = after(1);
      await book(customer, order);
      expect(await judged()).toEqual([[outcome, 0]]);
      now = after(13);
      await rule(5);
      await run(true);
      expect(await judged()).toEqual([[outcome, 0]]);
      expect(await balance(customer)).toEqual(none);
      expect(failures()).toEqual([]);
    });

    describe("on the travel itself", () => {
      const parts = { base: 220, taxes: 22, fees: 12.76 };
      const priced = { price: 254.76, breakdown: parts };
      const set = (choices: Partial<EarningChoices> | null, change: Partial<EarningSettingsInput> = {}) =>
        publishEarningSettings(services, "staff-1", { product: null, provider: null, choices: choices && { ...proposed, ...choices }, startsAt: null, reason: "Test", ...change }, randomUUID());
      const id = (result: Awaited<ReturnType<typeof set>>) => (result as { id: number }).id;
      /** As in the plan: 1%, and 10 points for AUD 1. */
      beforeEach(async () => {
        now = after(1);
        await rule(1);
        await rule(1, { product: "Flight" });
        await value(10);
      });

      it("leave out taxes and fees until staff choose otherwise, and keep how they came about", async () => {
        const customer = await addMember();
        now = after(2);
        await book(customer, priced);
        await judged();
        expect(await awards()).toEqual([expect.objectContaining({ outcome: "Earned", settingsId: null, price: 254.76, taxes: 22, fees: 12.76, coupon: 0, paid: 254.76, counted: 220, points: 22 })]);
        expect(await balance(customer)).toEqual({ ...none, pending: 22 });
      });

      it.each(bases.flatMap((basis, index) => roundings.map((rounding, column) => [basis, rounding, [254.76, 232.76, 220][index]!, [[25, 25, 25.476], [23, 23, 23.276], [22, 22, 22]][index]![column]!] as const)))(
        "are what the settings say: %s, %s", async (basis, rounding, counted, points) => {
          const customer = await addMember();
          const settingsId = id(await set({ basis, rounding }));
          now = after(2);
          await book(customer, priced);
          await judged();
          expect(await awards()).toMatchObject([{ outcome: "Earned", settingsId, counted, points }]);
          expect((await balance(customer)).pending).toBe(points);
        });

      it("add up to 30 from AUD 254.76 and AUD 45.24", async () => {
        const customer = await addMember();
        await set({ basis: "Gross" });
        now = after(2);
        await book(customer, priced);
        await book(customer, { price: 45.24 });
        await judged();
        expect((await awards()).map(({ points }) => points).sort()).toEqual([25.476, 4.524]);
        expect((await balance(customer)).pending).toBe(30);
      });

      it.each([
        [{ withoutBreakdown: "Gross" }, ["Earned", 254.76, 25.476]], [{ withoutBreakdown: "Nothing" }, ["NoBreakdown", null, 0]], [{ withoutBreakdown: "Nothing", basis: "Gross" }, ["Earned", 254.76, 25.476]],
      ] as [Partial<EarningChoices>, unknown[]][])("follow %j when the supplier gave no breakdown", async (choices, expected) => {
        const customer = await addMember();
        await set(choices);
        now = after(2);
        await book(customer, { price: 254.76 });
        await judged();
        await judged();
        expect((await awards()).map(({ outcome, counted, points, taxes, fees }) => [outcome, counted, points, taxes, fees])).toEqual([[...expected, null, null]]);
        expect((await balance(customer)).pending).toBe(expected[2]);
      });

      it("go by the settings from when payment was opened, the most exact first", async () => {
        const customer = await addMember();
        const later = id(await set({ basis: "Gross" }, { startsAt: after(3) }));
        const hotels = id(await set({ basis: "WithoutTaxes" }, { product: "Hotel", startsAt: after(4) }));
        const nuitee = id(await set({ rounding: "Down", basis: "Gross" }, { product: "Hotel", provider: LITEAPI, startsAt: after(5) }));
        for (const [minutes, products] of [[2, ["Hotel"]], [3, ["Hotel"]], [4, ["Hotel"]], [4, ["Flight"]], [5, ["Hotel"]]] as [number, Product[]][]) {
          await book(customer, { ...priced, products, at: after(minutes) });
        }
        now = after(20);
        await awardPoints(services);
        expect((await awards()).map(({ settingsId, points }) => [settingsId, points]).sort()).toEqual([[null, 22], [later, 25.476], [hotels, 23.276], [later, 25.476], [nuitee, 25]].sort());
      });

      it("go back exactly when the booking is cancelled, before and after the trip", async () => {
        const customer = await addMember();
        await set({ basis: "Gross" });
        now = after(2);
        const [first, second] = [await book(customer, priced), await book(customer, { price: 45.24 })];
        await judged();
        await change(first.id, "Cancelled");
        await settlePoints(services);
        expect(await balance(customer)).toEqual({ ...none, pending: 4.524 });
        now = new Date("2027-02-16T00:00:00Z");
        await settlePoints(services);
        expect(await balance(customer)).toEqual({ ...none, available: 4.524 });
        await change(second.id, "Cancelled");
        now = new Date("2027-02-16T02:00:00Z");
        await settlePoints(services);
        expect(await balance(customer)).toEqual(none);
        expect((await entries(customer)).map(({ kind, pending, available }) => [kind, pending, available])).toEqual(expect.arrayContaining([
          ["Pending", 25.476, 0], ["Reversed", -25.476, 0], ["Pending", 4.524, 0], ["Available", -4.524, 4.524], ["Reversed", 0, -4.524]]));
      });

      it("take the whole coupon off what counts, and never below zero", async () => {
        const customer = await addMember();
        const { app } = await start();
        now = after(2);
        for (const amount of [100, 230]) {
          const checkout = await book(customer, priced);
          app.supplier.reply("POST /vouchers", { voucher: { id: amount } });
          const { coupon } = await issueCoupon(app.services, "staff-1", {
            customerId: null, benefit: { kind: "fixed_amount", value: amount }, minimumSpend: 0, startsOn: "2026-12-01", endsOn: "2027-06-30", usageLimit: 1, budget: null,
            reason: "Test", terms: "One.", checkoutId: null, supportTicketId: null,
          }, randomUUID()) as { coupon: { id: string } };
          await database.db.run("update booking.checkout_revisions set coupon_id = $2, discount = $3, total = total - $3 where checkout_session_id = $1", [checkout.id, coupon.id, amount]);
        }
        await judged();
        expect((await awards()).map(({ outcome, coupon, paid, counted, points }) => [outcome, coupon, paid, counted, points]).sort())
          .toEqual([["Earned", 100, 154.76, 120, 12], ["TooSmall", 230, 24.76, 0, 0]]);
      });

      it("are not judged again for bookings from before, whose awards stay as they were", async () => {
        const customer = await addMember();
        now = after(2);
        const { components: [component] } = await book(customer, priced);
        const { ruleId, valueId } = (await database.db.one<{ ruleId: number; valueId: number }>(
          `select (select max(id) from rewards.earning_rules) as "ruleId", (select max(id) from rewards.point_values) as "valueId"`))!;
        await database.db.run(`insert into rewards.awards (component_booking_id, customer_id, outcome, rule_id, value_id, paid, points, created_at)
          values ($1, $2, 'Earned', $3, $4, 254.76, 25, $5)`, [component!.id, customer, ruleId, valueId, now]);
        await judged();
        expect(await awards()).toEqual([expect.objectContaining({ points: 25, paid: 254.76, price: null, taxes: null, fees: null, coupon: null, counted: null, settingsId: null })]);
        expect(await entries(customer)).toEqual([]);
      });

      it("are the exact cents of the final price check in a whole journey", async () => {
        const guest = await start();
        const { app } = guest;
        await guest.join();
        for (const route of ["POST /v3.0/hotels/rates", "POST /v3.0/rates/prebook"]) app.supplier.reply(route, recording(route.includes("hotels") ? "hotel-rates" : "hotel-prebook"));
        guest.answerHotel({}, 734.81);
        app.supplier.paidAmount = 73_481;
        const checkout = await app.acceptOffer(true);
        await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
        app.advance(10);
        await guest.jobs();
        expect(await awards()).toMatchObject([{ outcome: "Earned", price: 734.81, taxes: 65.49, fees: 0, counted: 669.32, points: 66.932 }]);
      });

      it.each([
        ["awards_breakdown_check", { taxes: 1 }], ["awards_breakdown_check", { price: 10, coupon: 0, taxes: 9, fees: 2 }], ["awards_price_less_coupon_check", { price: 11, coupon: 0 }],
        ["awards_counted_within_paid_check", { price: 10, coupon: 0, counted: 10.01 }], ["awards_earned_check", { price: 10, coupon: 0, counted: 0 }], ["awards_points_check", { points: 0.0001 }],
      ])("cannot be saved with sums that do not agree: %s %j", async (constraint, change) => {
        const customer = await addMember();
        const { components: [component] } = await book(customer, { price: 10 });
        const row = {
          component_booking_id: component!.id, customer_id: customer, outcome: "Earned", rule_id: id(await rule(1) as never), value_id: id(await value(10) as never), paid: 10, points: 1, created_at: now, ...change,
        };
        const names = Object.keys(row);
        await expect(database.db.run(`insert into rewards.awards (${names.join(", ")}) values (${names.map((_, index) => `$${index + 1}`).join(", ")})`, Object.values(row))).rejects.toMatchObject({ constraint });
      });
    });

    it("say which rule paid nothing", async () => {
      const customer = await addMember();
      const none = await rule(0, { provider: LITEAPI });
      now = after(1);
      await book(customer);
      await judged();
      expect(await awards()).toMatchObject([{ outcome: "NoRule", ruleId: (none as { id: number }).id }]);
    });

    it("need a value", async () => {
      const customer = await addMember();
      await database.db.run("alter table rewards.point_values disable trigger reject_change");
      await database.db.run("update rewards.point_values set created_at = $1", [after(5)]);
      await database.db.run("alter table rewards.point_values enable trigger reject_change");
      now = after(1);
      await book(customer);
      expect(await judged()).toEqual([["NoValue", 0]]);
      expect((await awards())[0]!.valueId).toBeNull();
    });

    it("follow the provider's own rule and maximum", async () => {
      const customer = await addMember();
      await rule(10, { product: "Flight", provider: LITEAPI, maximumPoints: 7_500 });
      now = after(1);
      await book(customer, { products: ["Flight"] });
      now = after(2);
      await book(customer);
      expect(await judged()).toEqual([["Earned", 7_500], ["Earned", 2_000]]);
    });

    it("are none with Duffel, which collects no payment, whatever the rule for any provider", async () => {
      await rule(10, { product: "Flight" });
      now = after(1);
      await book(await addMemberAt(launchedAt), { products: ["Flight"], provider: DUFFEL, isCollected: false });
      expect(await judged()).toEqual([]);
    });

    it("are not for a booking without money collected, before the programme, or that does not stand", async () => {
      const customer = await addMember();
      await book(customer, { at: new Date(launchedAt.getTime() - 1) });
      now = after(1);
      await book(customer, { isCollected: false });
      const pending = await book(customer);
      await database.db.run("update booking.component_bookings set status = 'BookingPending' where checkout_session_id = $1", [pending.id]);
      const unpaid = await book(customer);
      await database.db.run("update booking.payment_attempts set status = 'RefundRequired' where checkout_session_id = $1", [unpaid.id]);
      expect(await judged()).toEqual([]);
      // It is confirmed much later, and still counts from its payment.
      await run(false);
      now = after(3_000);
      await database.db.run("update booking.component_bookings set status = 'Completed' where checkout_session_id = $1", [pending.id]);
      await awardPoints(services);
      expect(await awards()).toMatchObject([{ componentId: pending.components[0]!.id, outcome: "Earned" }]);
    });

    it("are never for the time before the programme first started, whatever stopped and started since", async () => {
      await database.db.run("truncate rewards.programme_changes");
      const customer = await addCustomer();
      now = after(1);
      await book(customer);
      expect(await judged()).toEqual([]);
      await run(true);
      now = after(60);
      await run(false);
      expect(await judged()).toEqual([]);
    });

    it("count the payment that was made, not one that failed", async () => {
      const customer = await addCustomer();
      now = after(1);
      const checkout = paidCheckout(customer, { at: after(3) });
      checkout.payments.unshift({ ...checkout.payments[0]!, id: randomUUID(), status: "Failed", providerPaymentReference: "first", providerReturnReference: null, createdAt: now.toISOString() });
      await saveCheckout(database.db, checkout);
      now = after(2);
      await join(services, customer, 1);
      now = after(12);
      await awardPoints(services);
      expect(await awards()).toEqual([]);
      now = after(13);
      await awardPoints(services);
      expect(await awards()).toMatchObject([{ outcome: "Earned", points: 2_000 }]);
    });

    it("are each booking's own in a checkout with two", async () => {
      const customer = await addMember();
      now = after(1);
      const checkout = await book(customer, { products: ["Hotel", "Flight"] });
      await judged();
      expect((await awards()).map(({ componentId, points }) => [componentId, points]).sort()).toEqual(checkout.components.map(({ id }, index) => [id, [2_000, 500][index]]).sort());
      expect(await balance(customer)).toEqual({ ...none, pending: 2_500 });
    });

    it("are given once when two runs judge one booking at once", async () => {
      const customer = await addMember();
      now = after(1);
      await book(customer);
      now = after(12);
      await whileLocked("rewards.members", "customer_id", customer, 2, () => {
        const first = awardPoints(services);
        // The second run comes long after, while the first still has not finished.
        const second = vi.waitFor(async () => expect(await database.db.query("select 1 from rewards.looks")).toHaveLength(1)).then(() => {
          now = after(120);
          return awardPoints(services);
        });
        return [first, second];
      });
      expect(await awards()).toHaveLength(1);
      expect(await entries(customer)).toHaveLength(1);
      expect(await database.db.query("select 1 from rewards.looks")).toEqual([]);
      expect(failures()).toEqual([]);
    });

    it("are left to the run that took the booking first", async () => {
      const customer = await addMember();
      now = after(1);
      const [component] = (await book(customer)).components;
      now = after(12);
      let second: Promise<void>;
      await database.db.transaction(async (tx) => {
        await tx.run("insert into rewards.looks (component_booking_id, next_at) values ($1, $2)", [component!.id, after(72)]);
        second = awardPoints(services);
        await waitingOnLocks(tx, 1);
      });
      await second!;
      expect(await awards()).toEqual([]);
      // That run died. The booking is not lost.
      now = after(72);
      await awardPoints(services);
      expect(await awards()).toHaveLength(1);
    });

    it("are not given for a booking cancelled while its turn came", async () => {
      const customer = await addMember();
      now = after(1);
      const checkout = await book(customer);
      now = after(12);
      await whileLocked("rewards.members", "customer_id", customer, 1, () => [awardPoints(services)],
        () => change(checkout.id, "Cancelled"));
      expect(await awards()).toEqual([]);
    });

    it("saves an award and its entry together, or neither", async () => {
      const customer = await addMember();
      now = after(1);
      const [component] = (await book(customer)).components;
      now = after(12);
      await breakBooking("entries", [component!.id]);
      await awardPoints(services);
      expect(await awards()).toEqual([]);
      expect(await database.db.query("select 1 from rewards.due_awards")).toEqual([]);
      // Neither the message nor the detail, which name the customer.
      expect(JSON.stringify(failures())).not.toContain(customer);
      expect(failures()).toEqual([{ message: "points could not be awarded", componentId: component!.id, ...cause }]);
      await mend("entries");
      now = after(72);
      await awardPoints(services);
      expect(await balance(customer)).toEqual({ ...none, pending: 2_000 });
    });

    it("come 50 bookings at a time, oldest first, and past any that always fail", async () => {
      const customer = await addMember();
      const ids: string[] = [];
      for (let index = 0; index < 52; index++) {
        now = after(1 + index / 60);
        ids.push((await book(customer)).components[0]!.id);
      }
      await breakBooking("awards", ids.slice(0, 50));
      try {
        now = after(12);
        await awardPoints(services);
        expect(failures().map(({ componentId }) => componentId)).toEqual(ids.slice(0, 50));
        expect(await awards()).toEqual([]);
        now = after(13);
        await awardPoints(services);
        expect((await awards()).map(({ componentId }) => componentId)).toEqual(ids.slice(50));
        expect(failures()).toHaveLength(50);
      } finally {
        await mend("awards");
      }
      now = after(72);
      await awardPoints(services);
      expect(await awards()).toHaveLength(52);
    });

    it("name the kind of error when the database is not at fault", async () => {
      const customer = await addMember();
      await rule(100);
      await value(10_000);
      now = after(1);
      const [component] = (await book(customer, { price: 9_000_000_000_000 })).components;
      expect(await judged()).toEqual([]);
      expect(failures()).toEqual([{ message: "points could not be awarded", componentId: component!.id, error: "RangeError" }]);
    });

    const status = (checkout: Checkout, to: string) =>
      database.db.run("update booking.component_bookings set status = $2 where checkout_session_id = $1", [checkout.id, to]);
    const judge = async (minutes: number) => {
      now = after(minutes);
      await awardPoints(services);
      return (await awards()).length;
    };
    const days = 24 * 60;

    it("come within the hour for a booking confirmed 8 days after its payment", async () => {
      const customer = await addMember();
      now = after(1);
      const checkout = await book(customer);
      await status(checkout, "BookingPending");
      expect(await judge(8 * days)).toBe(0);
      await status(checkout, "Confirmed");
      // Payments this old are only looked for once an hour.
      expect(await judge(8 * days + 59)).toBe(0);
      expect(await judge(8 * days + 60)).toBe(1);
      expect(await balance(customer)).toEqual({ ...none, pending: 2_000 });
    });

    it("come in the next run for a booking confirmed within 7 days", async () => {
      now = after(1);
      const checkout = await book(await addMemberAt(launchedAt));
      await status(checkout, "BookingPending");
      expect(await judge(7 * days - 1)).toBe(0);
      await status(checkout, "Confirmed");
      expect(await judge(7 * days)).toBe(1);
    });

    it("come for what was paid during a long switch-off", async () => {
      const customer = await addMember();
      expect(await judge(1)).toBe(0);
      now = after(2);
      await book(customer);
      for (const day of [1, 10, 30]) await awardPoints({ ...services, rewardsEnabled: false, now: () => after(day * days) });
      expect(await judge(40 * days)).toBe(1);
    });

    it("are looked for again the next minute when the hourly look fails, dies or is full", async () => {
      const customer = await addMember();
      const ids: string[] = [];
      for (let index = 0; index < 52; index++) {
        now = after(1 + index / 60);
        ids.push((await book(customer)).components[0]!.id);
      }
      await database.db.run("create or replace function pg_temp_fail() returns trigger language plpgsql as $$ begin raise exception 'broken'; end; $$");
      await database.db.run("create trigger broken before insert on rewards.looks execute function pg_temp_fail()");
      try {
        now = after(20 * days);
        await expect(awardPoints(services)).rejects.toThrow("broken");
      } finally {
        await database.db.run("drop trigger broken on rewards.looks");
      }
      expect(await judge(20 * days + 1)).toBe(50);
      expect(await judge(20 * days + 2)).toBe(52);
    });

    it("are looked for again the next minute when another run held the first 50", async () => {
      const customer = await addMember();
      const ids: string[] = [];
      for (let index = 0; index < 80; index++) {
        now = after(1 + index / 60);
        ids.push((await book(customer)).components[0]!.id);
      }
      now = after(20 * days);
      let second: Promise<void>;
      await database.db.transaction(async (tx) => {
        await tx.run("insert into rewards.looks (component_booking_id, next_at) select unnest($1::uuid[]), $2", [ids.slice(0, 50), after(20 * days + 60)]);
        second = awardPoints(services);
        await waitingOnLocks(tx, 1);
      });
      await second!;
      expect([(await awards()).length, await database.db.query("select 1 from rewards.full_looks")]).toEqual([0, []]);
      expect(await judge(20 * days + 1)).toBe(30);
      expect(await database.db.query("select 1 from rewards.full_looks")).toHaveLength(1);
    });

    it("are looked for although another clock was far ahead", async () => {
      const customer = await addMember();
      expect(await judge(100 * days)).toBe(0);
      now = after(1);
      await book(customer);
      expect(await judge(20 * days)).toBe(1);
    });

    it("count for a customer who left and joined again between booking and stay", async () => {
      const customer = await addMember();
      now = after(1);
      await book(customer);
      now = after(2);
      await leave(services, customer);
      now = after(3);
      await book(customer);
      now = after(5);
      await join(services, customer, 1);
      now = after(13);
      await awardPoints(services);
      expect((await awards()).map(({ outcome, points }) => [outcome, points])).toEqual([["Earned", 2_000], ["NotMember", 0]]);
      for (const at of ["2027-02-15T11:59:00Z", "2027-02-15T12:00:00Z"]) await settlePoints({ ...services, now: () => new Date(at) });
      expect(await balance(customer)).toEqual({ ...none, available: 2_000 });
      expect(await entries(customer)).toHaveLength(2);
    });

    it("leave no notes behind of bookings that nobody will judge", async () => {
      const checkout = await book(await addMember());
      const note = (at: Date) => database.db.run(
        "insert into rewards.looks (component_booking_id, next_at) values ($1, $2) on conflict (component_booking_id) do update set next_at = excluded.next_at", [checkout.components[0]!.id, at]);
      const notes = async () => (await database.db.query("select 1 from rewards.looks")).length;
      await status(checkout, "Cancelled");
      now = after(5 * days);
      await note(after(2 * days));
      await settlePoints(services);
      expect(await notes()).toBe(1);
      await note(after(2 * days - 1));
      await settlePoints(services);
      expect(await notes()).toBe(0);
    });

    it("stay as they are for good", async () => {
      now = after(1);
      await book(await addMember());
      await judged();
      await expect(database.db.run("update rewards.awards set points = 1")).rejects.toThrow("append-only");
      await expect(database.db.run("delete from rewards.awards")).rejects.toThrow("append-only");
    });
  });

  const dueAwards = async () => (await database.db.query<{ at: Date }>("select due_at as at from rewards.due_awards order by due_at")).map(({ at }) => at.toISOString());
  /** A member's booking, judged. The stay ends on 13 February, so its points come at noon on the 15th. */
  const awarded = async (order: Order = {}) => {
    now = launchedAt;
    const customerId = await addMember();
    now = after(1);
    const checkout = await book(customerId, order);
    now = after(12);
    await awardPoints(services);
    expect(failures()).toEqual([]);
    const componentId = checkout.components[0]!.id;
    const { id } = (await awards()).find((item) => item.componentId === componentId)!;
    return { customerId, checkout, componentId, awardId: id };
  };
  const settleAt = async (at: string) => {
    now = new Date(at);
    await settlePoints(services);
  };
  const due = "2027-02-15T12:00:00.000Z";
  const released = { ...none, available: 2_000 };
  const waiting = { ...none, pending: 2_000 };
  const setStatus = (componentId: string, status: string) => database.db.run("update booking.component_bookings set status = $2 where id = $1", [componentId, status]);

  describe("released", () => {
    it("are available once a whole day has passed after check-out", async () => {
      const guest = await start();
      await guest.join();
      await guest.bookHotel();
      guest.app.advance(10);
      await guest.jobs();
      for (const at of ["2027-02-13T12:00:00Z", "2027-02-15T00:00:00Z", "2027-02-15T11:59:00Z"]) {
        guest.goTo(at);
        await guest.jobs();
        expect(await guest.balance(), at).toEqual(waiting);
      }
      guest.goTo("2027-02-15T12:00:00Z");
      await guest.jobs({ rewardsEnabled: false });
      expect(await guest.balance()).toEqual(released);
      const { id } = (await awards())[0]!;
      expect((await entries(await guest.customer()))[1]).toEqual({ kind: "Available", pending: -2_000, available: 2_000, dedupeKey: `release:${id}` });
      expect(await dueAwards()).toEqual([]);
      guest.goTo("2027-02-20T00:00:00Z");
      await guest.jobs();
      expect(await entries(await guest.customer())).toHaveLength(2);
      expect(failures()).toEqual([]);
    });

    it.each([
      ["earlier", "2027-02-12", "2027-02-14T11:59:00Z", "2027-02-14T12:00:00Z"],
      ["later", "2027-02-16", "2027-02-18T11:59:00Z", "2027-02-18T12:00:00Z"],
    ])("move with a check-out that the hotel moved %s", async (_, checkout, before, then) => {
      const guest = await start();
      await guest.join();
      await guest.bookHotel();
      guest.app.advance(10);
      await guest.jobs();
      guest.answerHotel({ checkout });
      guest.goTo("2027-02-01T00:00:00Z");
      await guest.jobs();
      guest.goTo(before);
      await guest.jobs();
      expect(await guest.balance()).toEqual(waiting);
      guest.goTo(then);
      await guest.jobs();
      expect(await guest.balance()).toEqual(released);
    });

    it("are looked at daily until then, and when it is time", async () => {
      await awarded();
      expect(await dueAwards()).toEqual([after(12 + 24 * 60).toISOString()]);
      await settleAt("2027-01-10T06:00:00Z");
      expect(await dueAwards()).toEqual(["2027-01-11T06:00:00.000Z"]);
      await settleAt("2027-02-14T13:00:00Z");
      expect(await dueAwards()).toEqual([due]);
    });

    it.each([null, { ...stayFacts, checkOut: "2027-02-31x" }, { ...stayFacts, checkOut: "" }] as (OfferFacts | null)[])("stay pending while nobody knows when the trip ends: %j", async (facts) => {
      const { customerId } = await awarded({ facts });
      await settleAt("2028-01-01T00:00:00Z");
      expect(await balance(customerId)).toEqual(waiting);
      expect(await dueAwards()).toEqual(["2028-01-02T00:00:00.000Z"]);
      expect(failures()).toEqual([]);
    });

    it.each(["this booking", "the whole checkout", "the checkout, for this booking"])("wait for an open case about %s", async (about) => {
      const { customerId, checkout, componentId } = await awarded();
      const caseId = randomUUID();
      const id = about === "this booking"
        ? (await openCase(database.db, now, { scope: "test", key: [componentId], componentId, category: "Test", reason: "test" }))!
        : caseId;
      if (id === caseId) {
        await database.db.run(
          `insert into booking.booking_recovery_cases (id, checkout_session_id, component_booking_id, dedupe_key, reason, created_at) values ($1, $2, $3, 'x', 'test', $4)`,
          [id, checkout.id, about === "the whole checkout" ? null : componentId, now]);
      }
      await settleAt(due);
      expect(await balance(customerId)).toEqual(waiting);
      await changeCase(database.db, now, id, "staff-1", { action: "resolve", note: "Done" });
      expect(await dueAwards()).toEqual(["2027-02-16T12:00:00.000Z"]);
      await settleAt("2027-02-16T12:00:00Z");
      expect(await balance(customerId)).toEqual(released);
    });

    describe("with a cancellation the customer asked for", () => {
      const guestCancelling = async (answer: (app: Awaited<ReturnType<typeof start>>["app"]) => void) => {
        const guest = await start();
        await guest.join();
        const { id, componentId } = await guest.bookHotel();
        guest.app.advance(10);
        await guest.jobs();
        answer(guest.app);
        const reply = await guest.app.send("POST", `/checkouts/${id}/components/${componentId}/cancellation`, { acceptedRefundAmount: 0 });
        guest.goTo("2027-02-15T12:00:00Z");
        await guest.jobs();
        return { ...guest, id, status: reply.status };
      };
      const cancelRoute = "PUT /v3.0/bookings/hotel-booking-1";

      it("wait while it is accepted and not finished", async () => {
        const guest = await guestCancelling((app) => app.supplier.reply(cancelRoute, { data: { bookingId: "hotel-booking-1", status: "PENDING" } }));
        expect(guest.status).toBe(202);
        expect(await guest.balance()).toEqual(waiting);
        expect(await dueAwards()).toEqual(["2027-02-16T12:00:00.000Z"]);
        guest.goTo("2027-02-16T12:00:00Z");
        await guest.jobs();
        expect(await guest.balance()).toEqual(waiting);
        // Also when staff have closed their case about it.
        await database.db.run("update booking.operational_cases set resolved_at = $1 where resolved_at is null", [new Date("2027-02-16T12:00:00Z")]);
        guest.goTo("2027-02-17T12:00:00Z");
        await guest.jobs();
        expect(await guest.balance()).toEqual(waiting);
        await change(guest.id, "Cancelled");
        guest.app.advance(1);
        await guest.jobs();
        expect(await guest.balance()).toEqual(none);
        expect((await entries(await guest.customer())).map(({ kind }) => kind)).toEqual(["Pending", "Reversed"]);
      });

      const accepts = (app: Awaited<ReturnType<typeof start>>["app"]) => app.supplier.reply(cancelRoute, { data: { bookingId: "hotel-booking-1", status: "PENDING" } });

      it("come once staff record that the supplier declined it", async () => {
        const guest = await guestCancelling(accepts);
        expect(await guest.balance()).toEqual(waiting);
        const { components: [component] } = (await getBooking(database.db, guest.id))!;
        expect(await declineCancellation(guest.app.services, guest.id, component!.componentBookingId, markOf(component!.cancellation!), "They said no", "staff-1")).toBeNull();
        guest.goTo("2027-02-16T12:00:00Z");
        await guest.jobs();
        expect(await guest.balance()).toEqual(released);
        expect((await entries(await guest.customer())).map(({ kind }) => kind)).toEqual(["Pending", "Available"]);
      });

      it("go once the supplier finishes it", async () => {
        const guest = await guestCancelling(accepts);
        expect(await guest.balance()).toEqual(waiting);
        guest.answerHotel({ status: "CANCELLED" });
        guest.goTo("2027-02-16T12:01:00Z");
        await guest.jobs();
        expect(await guest.balance()).toEqual(none);
        expect((await entries(await guest.customer())).map(({ kind }) => kind)).toEqual(["Pending", "Reversed"]);
      });

      it("come when it was refused", async () => {
        const guest = await guestCancelling((app) => app.supplier.reply(cancelRoute, { error: { code: 400, description: "no" } }, 400));
        expect(guest.status).toBe(502);
        expect(await guest.balance()).toEqual(released);
      });

      it("come when it was never accepted", async () => {
        const guest = await guestCancelling((app) => app.supplier.fail(cancelRoute));
        expect(guest.status).toBe(502);
        expect((await database.db.one<{ request: object }>("select cancellation_request as request from booking.component_bookings"))!.request).toMatchObject({ acceptedAt: null });
        expect(await guest.balance()).toEqual(released);
      });
    });

    it("do not wait for a case about something else", async () => {
      const { customerId, checkout } = await awarded({ products: ["Hotel", "Flight"] });
      const flight = checkout.components[1]!.id;
      await openCase(database.db, now, { scope: "test", key: [flight], componentId: flight, category: "Test", reason: "test" });
      await database.db.run(
        "insert into booking.booking_recovery_cases (id, checkout_session_id, component_booking_id, dedupe_key, reason, created_at) values ($1, $2, $3, 'x', 'test', $4)",
        [randomUUID(), checkout.id, flight, now]);
      await openCase(database.db, now, { scope: "test", key: ["webhook"], componentId: null, category: "Test", reason: "test" });
      await settleAt(due);
      expect(await balance(customerId)).toEqual({ ...none, available: 2_000, pending: 500 });
    });

    it("wait while the booking does not stand", async () => {
      const { customerId, componentId } = await awarded();
      await setStatus(componentId, "RequiresSupport");
      await settleAt(due);
      expect(await balance(customerId)).toEqual(waiting);
      await setStatus(componentId, "Completed");
      await settleAt("2027-02-16T12:00:00Z");
      expect(await balance(customerId)).toEqual(released);
    });

    it("keep the rule and value of the award, and come to somebody who left", async () => {
      const { customerId } = await awarded();
      await rule(50);
      await value(1);
      await run(false);
      await leave(services, customerId);
      await settleAt(due);
      expect(await balance(customerId)).toEqual(released);
    });

    it("come once when two runs settle one booking at once", async () => {
      const { customerId } = await awarded();
      now = new Date(due);
      await whileLocked("rewards.members", "customer_id", customerId, 2, () => {
        const first = settlePoints(services);
        const second = vi.waitFor(async () => expect(await dueAwards()).not.toEqual([after(12 + 24 * 60).toISOString()])).then(() => {
          now = new Date("2027-02-15T14:00:00Z");
          return settlePoints(services);
        });
        return [first, second];
      });
      expect(await balance(customerId)).toEqual(released);
      expect(await entries(customerId)).toHaveLength(2);
      expect(failures()).toEqual([]);
    });

    it("are left to the run that took the booking first", async () => {
      const [taken, free] = [await awarded(), await awarded()];
      now = new Date(due);
      await database.db.transaction(async (tx) => {
        await tx.run("select 1 from rewards.due_awards where award_id = $1 for update", [taken.awardId]);
        await settlePoints(services);
      });
      expect(await balance(taken.customerId)).toEqual(waiting);
      expect(await balance(free.customerId)).toEqual(released);
    });

    it("do not come when the booking was cancelled while its turn came", async () => {
      const { customerId, checkout } = await awarded();
      now = new Date(due);
      await whileLocked("rewards.members", "customer_id", customerId, 1, () => [settlePoints(services)], () => change(checkout.id, "Cancelled"));
      expect((await entries(customerId)).map(({ kind }) => kind)).toEqual(["Pending"]);
    });

    it("come 50 bookings at a time, past any that always fail", async () => {
      const customerId = await addMember();
      const ids: string[] = [];
      for (let index = 0; index < 52; index++) {
        now = after(1 + index / 60);
        ids.push((await book(customerId)).components[0]!.id);
      }
      for (const minutes of [12, 13]) {
        now = after(minutes);
        await awardPoints(services);
      }
      await database.db.run(
        "update rewards.due_awards r set due_at = $2 from rewards.awards a where a.id = r.award_id and a.component_booking_id = any($1::uuid[])", [ids.slice(50), after(14)]);
      await database.db.run(
        "update rewards.due_awards r set due_at = $2 from rewards.awards a where a.id = r.award_id and a.component_booking_id = any($1::uuid[])", [ids.slice(0, 50), after(13)]);
      await breakBooking("entries", ids.slice(0, 50));
      try {
        await settleAt(due);
        expect(failures()).toHaveLength(50);
        expect(failures()[0]).toEqual({ message: "points could not be made available", componentId: expect.any(String), ...cause });
        expect((await balance(customerId)).available).toBe(0);
        await settleAt("2027-02-15T12:01:00Z");
        expect((await balance(customerId)).available).toBe(4_000);
        expect(failures()).toHaveLength(50);
      } finally {
        await mend("entries");
      }
      await settleAt("2027-02-15T13:00:00Z");
      expect((await balance(customerId))).toEqual({ ...none, available: 104_000 });
    });
  });

  describe("reversed", () => {
    const take = (customerId: string, points: number) =>
      adjust(services, "staff-1", { customerId, points, reason: "Test", componentBookingId: null }, randomUUID());

    it("go when the customer cancels before the trip", async () => {
      const guest = await start();
      await guest.join();
      const { id, componentId } = await guest.bookHotel();
      guest.app.advance(10);
      await guest.jobs();
      expect(await guest.balance()).toEqual(waiting);
      guest.app.supplier.reply("PUT /v3.0/bookings/hotel-booking-1", { data: { bookingId: "hotel-booking-1", status: "CANCELLED" } });
      await guest.app.ok("POST", `/checkouts/${id}/components/${componentId}/cancellation`, { acceptedRefundAmount: 0 });
      await guest.jobs({ rewardsEnabled: false });
      expect(await guest.balance()).toEqual(none);
      const award = (await awards())[0]!;
      expect(await entries(await guest.customer())).toEqual([
        { kind: "Pending", pending: 2_000, available: 0, dedupeKey: `award:${award.id}` },
        { kind: "Reversed", pending: -2_000, available: 0, dedupeKey: expect.stringMatching(`^reversal:${award.id}:\\d+$`) },
      ]);
      expect(await dueAwards()).toEqual([]);
      guest.goTo("2027-03-01T00:00:00Z");
      await guest.jobs();
      expect(await entries(await guest.customer())).toHaveLength(2);
      expect(failures()).toEqual([]);
    });

    it.each(["Cancelled", "Failed", "RefundRequired"])("go when the booking is %s after they became available", async (status) => {
      const { customerId, componentId } = await awarded();
      await settleAt(due);
      expect(await balance(customerId)).toEqual(released);
      await setStatus(componentId, status);
      await settleAt("2027-02-15T12:01:00Z");
      expect(await balance(customerId)).toEqual(none);
      expect((await entries(customerId)).at(-1)).toMatchObject({ kind: "Reversed", pending: 0, available: -2_000 });
    });

    it("go below zero when they were spent, also for somebody who left", async () => {
      const { customerId, componentId } = await awarded();
      await settleAt(due);
      expect(await take(customerId, -1_500)).toMatchObject({ ok: true });
      await leave(services, customerId);
      await setStatus(componentId, "Cancelled");
      await settleAt("2027-02-15T12:01:00Z");
      expect(await balance(customerId)).toEqual({ ...none, available: -1_500 });
    });

    it("take back this award's alone", async () => {
      const { customerId, checkout, componentId } = await awarded({ products: ["Hotel", "Flight"] });
      await adjust(services, "staff-1", { customerId, points: 70, reason: "Test", componentBookingId: null }, randomUUID());
      // The flight ends first, so its points are available by now.
      await settleAt("2027-02-13T13:00:00Z");
      expect(await balance(customerId)).toEqual({ available: 570, pending: 2_000, reserved: 0 });
      await setStatus(componentId, "Cancelled");
      await settleAt("2027-02-13T13:01:00Z");
      expect(await balance(customerId)).toEqual({ available: 570, pending: 0, reserved: 0 });
      await setStatus(checkout.components[1]!.id, "Cancelled");
      await settleAt("2027-02-13T13:02:00Z");
      expect(await balance(customerId)).toEqual({ ...none, available: 70 });
    });

    it("do not come back with the booking", async () => {
      const { customerId, componentId } = await awarded();
      await setStatus(componentId, "Cancelled");
      await settleAt("2027-01-01T00:00:00Z");
      await setStatus(componentId, "Confirmed");
      for (const at of ["2027-01-01T00:01:00Z", due, "2027-03-01T00:00:00Z"]) {
        await awardPoints({ ...services, now: () => new Date(at) });
        await settleAt(at);
      }
      await setStatus(componentId, "Cancelled");
      await settleAt("2027-03-01T02:00:00Z");
      expect(await balance(customerId)).toEqual(none);
      expect(await entries(customerId)).toHaveLength(2);
      expect(failures()).toEqual([]);
    });

    it("leave a booking that earned nothing, and one that staff look into", async () => {
      const nothing = await awarded({ currency: "NZD" });
      const doubtful = await awarded();
      await setStatus(nothing.componentId, "Cancelled");
      await setStatus(doubtful.componentId, "RequiresSupport");
      await settleAt("2027-01-01T00:00:00Z");
      expect(await entries(nothing.customerId)).toEqual([]);
      expect(await balance(doubtful.customerId)).toEqual(waiting);
      expect(await database.db.query("select 1 from rewards.looks")).toEqual([]);
    });

    it("go once when two runs settle one booking at once", async () => {
      const { customerId, componentId } = await awarded();
      await setStatus(componentId, "Cancelled");
      now = after(20);
      await whileLocked("rewards.members", "customer_id", customerId, 2, () => {
        const first = settlePoints(services);
        const second = vi.waitFor(async () => expect(await database.db.query("select 1 from rewards.looks")).toHaveLength(1)).then(() => {
          now = after(120);
          return settlePoints(services);
        });
        return [first, second];
      });
      expect(await entries(customerId)).toHaveLength(2);
      expect(await balance(customerId)).toEqual(none);
      expect(failures()).toEqual([]);
    });

    it("go in the next run when the cancellation came just after the release", async () => {
      const { customerId, checkout } = await awarded();
      await settleAt(due);
      await change(checkout.id, "Cancelled");
      expect(await balance(customerId)).toEqual(released);
      await settlePoints(services);
      expect(await balance(customerId)).toEqual(none);
    });

    it("go in the next run when the cancellation is still being saved, and neither waits for the other", async () => {
      const customerId = await addMember();
      now = after(1);
      const checkout = await book(customerId);
      now = after(12);
      // The save holds its rows until both jobs are done, so waiting for it would never end.
      await database.db.transaction(async (tx) => {
        await change(checkout.id, "Cancelled", tx);
        await awardPoints(services);
        await settleAt(due);
      });
      expect(await balance(customerId)).toEqual(released);
      await settlePoints(services);
      expect(await balance(customerId)).toEqual(none);
      expect(failures()).toEqual([]);
    });

    it("stay when the booking stands again once its turn comes", async () => {
      const { customerId, checkout } = await awarded();
      await change(checkout.id, "Cancelled");
      now = after(20);
      await whileLocked("rewards.members", "customer_id", customerId, 1, () => [settlePoints(services)], () => change(checkout.id, "Confirmed"));
      expect(await balance(customerId)).toEqual(waiting);
    });

    it("come past any that always fail, and do not stop the others from becoming available", async () => {
      const customerId = await addMember();
      const ids: string[] = [];
      for (let index = 0; index < 52; index++) {
        now = after(1 + index / 60);
        ids.push((await book(customerId)).components[0]!.id);
      }
      for (const minutes of [12, 13]) {
        now = after(minutes);
        await awardPoints(services);
      }
      await database.db.run("update booking.component_bookings set status = 'Cancelled' where id <> $1", [ids[51]]);
      await breakBooking("entries", ids.slice(0, 50));
      try {
        await settleAt(due);
        expect(failures()).toHaveLength(50);
        expect(failures()[0]).toEqual({ message: "points could not be reversed", componentId: expect.any(String), ...cause });
        for (const at of ["2027-02-15T12:01:00Z", "2027-02-15T12:02:00Z"]) await settleAt(at);
        expect(await balance(customerId)).toEqual({ ...none, available: 2_000, pending: 100_000 });
        expect(failures()).toHaveLength(50);
      } finally {
        await mend("entries");
      }
      await settleAt("2027-02-15T13:00:00Z");
      expect(await balance(customerId)).toEqual(released);
      // Those already reversed are not looked at again.
      await setStatus(ids[51]!, "Cancelled");
      await settleAt("2027-02-15T13:01:00Z");
      expect(await balance(customerId)).toEqual(none);
    });

    it("do not delay points that become available, however many there are", async () => {
      const waitingFor = await awarded();
      const customerId = await addMember();
      for (let index = 0; index < 50; index++) {
        now = after(13 + index / 60);
        await book(customerId);
      }
      now = after(30);
      await awardPoints(services);
      await database.db.run("update booking.component_bookings set status = 'Cancelled' where id <> $1", [waitingFor.componentId]);
      await settleAt(due);
      expect(await balance(customerId)).toEqual(none);
      expect(await balance(waitingFor.customerId)).toEqual(released);
    });
  });

  describe("checked against their bookings", () => {
    const check = (enabled = true) => checkAwards({ ...services, rewardsEnabled: enabled });
    const found = () => database.db.query<{ componentId: string; reason: string }>(
      `select component_booking_id as "componentId", reason from booking.operational_cases where category = 'PointsCheck' order by created_at, reason`);
    const checkAt = async (at: string) => {
      now = new Date(at);
      await check();
      return (await found()).map(({ reason }) => reason);
    };

    it("are left alone when they fit: waiting, released, reversed, and given to nobody", async () => {
      const members = await Promise.all([1, 2, 3].map(addMember));
      const [waitingFor, , cancelled] = [await book(members[0]!), await book(members[1]!), await book(members[2]!), await book(await addCustomer())];
      now = after(12);
      await awardPoints(services);
      await change(cancelled.id, "Cancelled");
      await settlePoints(services);
      expect(await checkAt("2027-01-10T00:00:00Z")).toEqual([]);
      await settleAt(due);
      expect(await balance(waitingFor.customerId)).toEqual(released);
      expect(await checkAt("2027-03-01T00:00:00Z")).toEqual([]);
    });

    it("are reported once when a cancelled booking still holds them, after the jobs had a day", async () => {
      const { checkout, componentId } = await awarded();
      await breakBooking("entries", [componentId]);
      try {
        await change(checkout.id, "Cancelled");
        await settlePoints(services);
        expect(await checkAt(after(60).toISOString())).toEqual([]);
        expect(await checkAt(after(26 * 60).toISOString())).toEqual(["points_left_on_ended_booking"]);
        expect(await checkAt(after(51 * 60).toISOString())).toEqual(["points_left_on_ended_booking"]);
      } finally {
        await mend("entries");
      }
      expect(await found()).toEqual([{ componentId, reason: "points_left_on_ended_booking" }]);
    });

    it.each([null, { ...stayFacts, checkOut: "" }] as (OfferFacts | null)[])("are reported when nobody knows when the trip ends (%j), which keeps them from nothing", async (facts) => {
      const { customerId, checkout, componentId } = await awarded({ facts });
      expect(await checkAt(after(30).toISOString())).toEqual([]);
      expect(await checkAt("2027-01-02T00:00:00Z")).toEqual(["trip_end_unknown_for_points"]);
      await database.db.run(
        `insert into booking.booking_versions
           (id, component_booking_id, version_number, observed_at, source, canonicalisation_version, canonical_snapshot_json, canonical_hash, metadata_json, flags_json, diff_json, severity, correlation_id)
         values ($1, $2, 1, $3, 'Test', '1', '{}', 'x', $4, '{}', '{}', 'Informational', 'x')`,
        [randomUUID(), componentId, now, JSON.stringify({ trip: { confirmation: "x", hotel: { propertyName: "Novotel", checkIn: "2027-02-11", checkOut: "2027-02-13", room: "Queen", inclusions: [], cancellationPolicy: "None" }, flights: [] } })]);
      expect(endOfTrip((await loadCheckout(database.db, checkout.id))!, componentId)).toBe("2027-02-13");
      await settleAt(due);
      expect(await balance(customerId)).toEqual(released);
    });

    it.each(["a case", "an accepted cancellation"])("are not reported for an unknown end while staff already have the booking through %s", async (through) => {
      const { componentId } = await awarded({ facts: null });
      if (through === "a case") await openCase(database.db, now, { scope: "test", key: [componentId], componentId, category: "Test", reason: "test" });
      else await database.db.run("update booking.component_bookings set cancellation_request = $2 where id = $1", [componentId, JSON.stringify({ acceptedAt: now.toISOString() })]);
      expect(await checkAt("2027-01-02T00:00:00Z")).toEqual([]);
    });

    it("are reported when they are still pending days after the trip, unless staff already have the booking", async () => {
      const [stuck, held] = [await awarded(), await awarded()];
      const other = (await openCase(database.db, now, { scope: "test", key: [held.componentId], componentId: held.componentId, category: "Test", reason: "test" }))!;
      await breakBooking("entries", [stuck.componentId]);
      try {
        await settleAt(due);
        expect(await checkAt("2027-02-17T00:00:00Z")).toEqual([]);
        expect(await checkAt("2027-02-19T00:00:00Z")).toEqual(["points_pending_after_trip"]);
      } finally {
        await mend("entries");
      }
      expect((await found())[0]!.componentId).toBe(stuck.componentId);
      await changeCase(database.db, now, other, "staff-1", { action: "resolve", note: "Done" });
      await settleAt("2027-02-20T00:00:00Z");
      for (const { customerId } of [stuck, held]) expect(await balance(customerId)).toEqual(released);
    });

    it("are reported when nothing looks at them any more", async () => {
      await awarded();
      await database.db.run("delete from rewards.due_awards");
      expect(await checkAt("2027-01-02T00:00:00Z")).toEqual(["points_pending_after_trip"]);
    });

    it("are reported when they are not what was written down", async () => {
      const { componentId } = await awarded();
      await database.db.run("alter table rewards.entries disable trigger user");
      try {
        await database.db.run("update rewards.entries set pending = 1 where component_booking_id = $1", [componentId]);
      } finally {
        await database.db.run("alter table rewards.entries enable trigger user");
      }
      expect(await checkAt("2026-12-30T00:00:00Z")).toEqual(["points_do_not_match_award"]);
    });

    it("are missed when a booking cannot be judged, but not for one that only waits for its turn", async () => {
      const checkout = await book(await addMember());
      const componentId = checkout.components[0]!.id;
      await breakBooking("awards", [componentId]);
      try {
        now = after(12);
        await awardPoints(services);
        // Nobody has looked since, as after points were switched off for long.
        now = after(50 * 60);
        await check();
        expect(await found()).toEqual([]);
        await awardPoints(services);
        now = after(75 * 60);
        await check(false);
        expect(await found()).toEqual([]);
        now = after(100 * 60);
        await check();
        expect(await found()).toEqual([{ componentId, reason: "booking_not_judged_for_points" }]);
      } finally {
        await mend("awards");
      }
    });

    it("are reported again a week after staff closed the case, if they still do not fit", async () => {
      await awarded({ facts: null });
      expect(await checkAt("2027-01-02T00:00:00Z")).toHaveLength(1);
      const { id } = (await database.db.one<{ id: string }>("select id from booking.operational_cases"))!;
      await changeCase(database.db, now, id, "staff-1", { action: "resolve", note: "Asked the hotel" });
      expect(await checkAt("2027-01-08T00:00:00Z")).toHaveLength(1);
      expect(await checkAt("2027-01-10T00:00:00Z")).toHaveLength(2);
    });

    it("are gone through 50 a minute, once a day, by one of the runs that overlap", async () => {
      const customerId = await addMember();
      for (let count = 0; count < 60; count++) await book(customerId, { facts: null });
      now = after(12);
      await awardPoints(services);
      now = after(13);
      await awardPoints(services);
      now = new Date("2027-01-02T00:00:00Z");
      await Promise.all([1, 2, 3].map(() => check()));
      expect([50, 60]).toContain((await found()).length);
      await check();
      expect(await found()).toHaveLength(60);
      // A later booking waits for the next day.
      await database.db.run("truncate booking.operational_cases cascade");
      now = new Date("2027-01-02T23:00:00Z");
      await check();
      expect(await found()).toEqual([]);
      now = new Date("2027-01-03T00:00:00Z");
      for (const _ of [1, 2]) await check();
      expect(await found()).toHaveLength(60);
    });
  });

  describe("corrected with their booking named", () => {
    const correct = (customerId: string, componentBookingId: string | null, points: number, requestId: string = randomUUID()) =>
      adjust(services, "staff-1", { customerId, points, reason: "Test", componentBookingId }, requestId);
    const refused = (code: string) => ({ ok: false, code });
    /** A booking paid by somebody who only joined later. */
    const unearned = async () => {
      now = after(1);
      const customerId = await addCustomer();
      const componentId = (await book(customerId)).components[0]!.id;
      now = after(12);
      await join(services, customerId, 1);
      await awardPoints(services);
      expect(await awards()).toMatchObject([{ outcome: "NotMember", points: 0 }]);
      return { customerId, componentId };
    };

    type Step = number | "due" | "cancelled" | "reinstated";
    type Seen = [step: Step, pending: number, available: number] | [step: number, refusedWith: string];
    const tooMany = "rewards_booking_points_too_low";
    const closed = "rewards_booking_not_adjustable";
    it.each([
      ["2,000 pending: debit", awarded, [[-500, 1_500, 0]]],
      ["2,000 pending: debit all", awarded, [[-2_000, 0, 0]]],
      ["2,000 pending: debit too many", awarded, [[-2_001, tooMany]]],
      ["2,000 pending: credit", awarded, [[500, 2_500, 0]]],
      ["2,000 pending: release", awarded, [["due", 0, 2_000]]],
      ["2,000 pending: cancel", awarded, [["cancelled", 0, 0]]],
      ["partly debited: debit", awarded, [[-500, 1_500, 0], [-1_501, tooMany], [-1_500, 0, 0]]],
      ["partly debited: credit", awarded, [[-500, 1_500, 0], [700, 2_200, 0]]],
      ["partly debited: release, cancel", awarded, [[-500, 1_500, 0], ["due", 0, 1_500], ["cancelled", 0, 0]]],
      ["partly debited: cancel", awarded, [[-500, 1_500, 0], ["cancelled", 0, 0]]],
      ["credited: release, cancel", awarded, [[500, 2_500, 0], ["due", 0, 2_500], ["cancelled", 0, 0]]],
      ["credited: cancel", awarded, [[500, 2_500, 0], ["cancelled", 0, 0]]],
      ["fully debited: debit", awarded, [[-2_000, 0, 0], [-1, tooMany]]],
      ["fully debited: credit, release", awarded, [[-2_000, 0, 0], [300, 300, 0], ["due", 0, 300]]],
      ["fully debited: release, credit, cancel", awarded, [[-2_000, 0, 0], ["due", 0, 0], [300, 0, 300], ["cancelled", 0, 0]]],
      ["fully debited: cancel, credit", awarded, [[-2_000, 0, 0], ["cancelled", 0, 0], [300, closed], ["reinstated", 0, 0], [300, 0, 300]]],
      ["released: debit, cancel", awarded, [["due", 0, 2_000], [-500, 0, 1_500], [-1_501, tooMany], ["cancelled", 0, 0]]],
      ["released: debit all, credit, cancel", awarded, [["due", 0, 2_000], [-2_000, 0, 0], [-1, tooMany], [300, 0, 300], ["cancelled", 0, 0]]],
      ["released: credit, cancel", awarded, [["due", 0, 2_000], [500, 0, 2_500], ["cancelled", 0, 0]]],
      ["reversed: debit or credit", awarded, [["cancelled", 0, 0], [500, closed], [-500, closed]]],
      ["reinstated: debit, release, cancel", awarded, [["cancelled", 0, 0], ["reinstated", 0, 0], [-1, tooMany], ["due", 0, 0], ["cancelled", 0, 0]]],
      ["reinstated: credit, debit, cancel, and again", awarded, [
        ["cancelled", 0, 0], ["reinstated", 0, 0], [2_000, 0, 2_000], [-500, 0, 1_500], ["due", 0, 1_500], ["cancelled", 0, 0],
        ["reinstated", 0, 0], [700, 0, 700], ["cancelled", 0, 0],
      ]],
      ["reversed after release, reinstated: credit, cancel", awarded, [["due", 0, 2_000], ["cancelled", 0, 0], ["reinstated", 0, 0], [2_000, 0, 2_000], ["cancelled", 0, 0]]],
      ["0 points: debit, credit, release, cancel", unearned, [[-1, tooMany], [2_000, 0, 2_000], [-500, 0, 1_500], ["due", 0, 1_500], ["cancelled", 0, 0]]],
      ["0 points: cancel", unearned, [["due", 0, 0], ["cancelled", 0, 0], [500, closed]]],
    ] as [string, () => Promise<{ customerId: string; componentId: string }>, Seen[]][])("%s", async (_, begin, steps) => {
      const { customerId, componentId } = await begin();
      let at = Date.parse(due) - 30 * 24 * 60 * minute;
      const seen: unknown[] = [];
      for (const [step] of steps) {
        now = new Date(step === "due" ? at = Math.max(at + minute, Date.parse(due)) : at += minute);
        const result = typeof step === "number" ? await correct(customerId, componentId, step) : null;
        if (step === "cancelled" || step === "reinstated") await setStatus(componentId, step === "cancelled" ? "Cancelled" : "Confirmed");
        // Twice, because the second run has nothing left to do.
        if (typeof step !== "number") for (const _ of [1, 2]) await settlePoints(services);
        const { pending, available } = await balance(customerId);
        seen.push(result && !result.ok ? [step, result.code] : [step, pending, available]);
      }
      expect(seen).toEqual(steps);
      // Nothing waits any more once the trip is over or cancelled.
      if (steps.some(([step]) => step === "due" || step === "cancelled")) expect(await dueAwards()).toEqual([]);
      expect(failures()).toEqual([]);
    });

    it("save which award they belong to, and nothing without a booking", async () => {
      const { customerId, componentId, awardId } = await awarded();
      await correct(customerId, componentId.toUpperCase(), -500);
      await correct(customerId, null, 70);
      expect(await database.db.query(`select award_id as "awardId", component_booking_id as "componentId", pending, available from rewards.entries where kind = 'Adjusted' order by number`))
        .toEqual([{ awardId, componentId, pending: -500, available: 0 }, { awardId: null, componentId: null, pending: 0, available: 70 }]);
      await setStatus(componentId, "Cancelled");
      await settlePoints(services);
      expect(await balance(customerId)).toEqual({ ...none, available: 70 });
    });

    it("get the first answer again, also when the points have moved since", async () => {
      const { customerId, componentId } = await awarded();
      const id = randomUUID();
      const first = await correct(customerId, componentId, -2_000, id);
      expect(first).toMatchObject({ ok: true });
      await settleAt(due);
      expect(await correct(customerId, componentId, -2_000, id)).toEqual(first);
      expect(await correct(customerId, componentId, -1_999, id)).toEqual(refused("rewards_request_reused"));
      await setStatus(componentId, "Cancelled");
      expect(await correct(customerId, componentId, -2_000, id)).toEqual(first);
      expect(await balance(customerId)).toEqual(none);
    });

    it("never take available points that the customer does not have", async () => {
      const { customerId, componentId } = await awarded();
      const other = await book(customerId);
      now = after(30);
      await awardPoints(services);
      await settleAt(due);
      expect(await correct(customerId, null, -3_000)).toMatchObject({ ok: true });
      expect(await correct(customerId, componentId, -1_001)).toEqual(refused("rewards_balance_too_low"));
      expect(await correct(customerId, componentId, -1_000)).toMatchObject({ ok: true });
      expect(await balance(customerId)).toEqual(none);
      // The other's points do not count for this one.
      await correct(customerId, null, 5_000);
      expect(await correct(customerId, componentId, -1_001)).toEqual(refused("rewards_booking_points_too_low"));
      expect(await correct(customerId, other.components[0]!.id, -2_000)).toMatchObject({ ok: true });
    });

    it("take pending points from somebody below zero", async () => {
      const spent = await awarded();
      const waiting = await book(spent.customerId, { facts: { ...stayFacts, checkOut: "2027-06-01" } as OfferFacts });
      now = after(30);
      await awardPoints(services);
      await settleAt(due);
      await correct(spent.customerId, null, -1_500);
      await setStatus(spent.componentId, "Cancelled");
      await settlePoints(services);
      expect(await balance(spent.customerId)).toEqual({ available: -1_500, pending: 2_000, reserved: 0 });
      expect(await correct(spent.customerId, waiting.components[0]!.id, -2_000)).toMatchObject({ ok: true });
      expect(await balance(spent.customerId)).toEqual({ ...none, available: -1_500 });
    });

    it("are refused for a booking that is not judged, and never saved", async () => {
      const customerId = await addMember();
      now = after(1);
      const [component] = (await book(customerId)).components;
      expect(await correct(customerId, component!.id, 500)).toEqual(refused("rewards_booking_not_adjustable"));
      expect(await entries(customerId)).toEqual([]);
      const stranger = await awarded();
      expect(await correct(customerId, stranger.componentId, 500)).toEqual(refused("rewards_booking_not_found"));
    });

    it.each(["Cancelled", "Failed", "RefundRequired"])("are refused for a booking that is %s, before its points are taken back", async (status) => {
      const { customerId, componentId } = await awarded();
      await setStatus(componentId, status);
      expect(await correct(customerId, componentId, 500)).toEqual(refused("rewards_booking_not_adjustable"));
      expect(await balance(customerId)).toEqual(waiting);
    });

    it("leave what the code before them saved", async () => {
      const { customerId, componentId, awardId } = await awarded();
      const old = { customerId, componentBookingId: componentId, createdAt: now };
      await addEntry(database.db, { ...old, kind: "Adjusted", available: 500, reason: "Old", actorSubject: "staff-1", dedupeKey: "adjustment:old" });
      await addEntry(database.db, { ...old, kind: "Reversed", pending: -2_000, awardId, dedupeKey: `reversal:${awardId}` });
      await setStatus(componentId, "Cancelled");
      for (const at of [due, "2027-02-15T14:00:00Z"]) await settleAt(at);
      expect(await balance(customerId)).toEqual({ ...none, available: 500 });
      expect(await entries(customerId)).toHaveLength(3);
      // Points given after it was reinstated go back all the same.
      await setStatus(componentId, "Confirmed");
      await correct(customerId, componentId, 900);
      await setStatus(componentId, "Cancelled");
      await settleAt("2027-02-15T15:00:00Z");
      expect(await balance(customerId)).toEqual({ ...none, available: 500 });
      expect(failures()).toEqual([]);
    });

    it.each([
      ["correction", [["Adjusted", -500, 0], ["Available", -1_500, 1_500]]],
      ["release", [["Available", -2_000, 2_000], ["Adjusted", 0, -500]]],
    ] as const)("move the right points when a release comes at the same moment, the %s first", async (first, moved) => {
      const { customerId, componentId } = await awarded();
      now = new Date(due);
      const work = [() => correct(customerId, componentId, -500), () => settlePoints(services)];
      if (first === "release") work.reverse();
      let second: Promise<unknown>;
      await whileLocked("rewards.members", "customer_id", customerId, 1, () => [work[0]!()], async (tx) => {
        second = work[1]!();
        await waitingOnLocks(tx, 2);
      });
      await second!;
      expect((await entries(customerId)).slice(1).map(({ kind, pending, available }) => [kind, pending, available])).toEqual(moved);
      expect(await balance(customerId)).toEqual({ ...none, available: 1_500 });
      expect(failures()).toEqual([]);
    });

    it("go back when a correction, a release and a reversal come at the same moment", async () => {
      const { customerId, componentId } = await awarded();
      now = new Date(due);
      const all: Promise<unknown>[] = [];
      await database.db.transaction(async (tx) => {
        // The correction has checked the booking and holds the member, and cannot save yet.
        await tx.run("lock table rewards.entries in share mode");
        all.push(correct(customerId, componentId, -500));
        await waitingOnLocks(tx, 1);
        all.push(settlePoints(services));
        await waitingOnLocks(tx, 2);
        await setStatus(componentId, "Cancelled");
        all.push(settlePoints(services));
        await waitingOnLocks(tx, 3);
      });
      expect((await Promise.all(all))[0]).toMatchObject({ ok: true });
      expect((await entries(customerId)).map(({ kind, pending, available }) => [kind, pending, available])).toEqual([["Pending", 2_000, 0], ["Adjusted", -500, 0], ["Reversed", -1_500, 0]]);
      expect(await balance(customerId)).toEqual(none);
      expect(await dueAwards()).toEqual([]);
      expect(failures()).toEqual([]);
    });

    it("take no more than the booking holds when two come at once", async () => {
      const { customerId, componentId } = await awarded();
      const results: unknown[] = [];
      await whileLocked("rewards.members", "customer_id", customerId, 2, () => [1, 2].map(async () => results.push(await correct(customerId, componentId, -1_500))));
      expect(results).toEqual(expect.arrayContaining([expect.objectContaining({ ok: true }), refused("rewards_booking_points_too_low")]));
      expect(await balance(customerId)).toEqual({ ...none, pending: 500 });
    });

    it("go back a second time once, when two runs come at once", async () => {
      const { customerId, componentId } = await awarded();
      await setStatus(componentId, "Cancelled");
      await settlePoints(services);
      await setStatus(componentId, "Confirmed");
      await correct(customerId, componentId, 2_000);
      await setStatus(componentId, "Cancelled");
      now = after(20);
      await whileLocked("rewards.members", "customer_id", customerId, 2, () => [
        settlePoints(services),
        vi.waitFor(async () => expect(await database.db.query("select 1 from rewards.looks")).toHaveLength(1)).then(() => {
          now = after(120);
          return settlePoints(services);
        }),
      ]);
      expect((await entries(customerId)).map(({ kind }) => kind)).toEqual(["Pending", "Reversed", "Adjusted", "Reversed"]);
      expect(await balance(customerId)).toEqual(none);
      expect(failures()).toEqual([]);
    });
  });

  describe("of an account that is closed", () => {
    const take = (customerId: string, points: number) => adjust(services, "staff-1", { customerId, points, reason: "Test", componentBookingId: null }, randomUUID());
    const close = async (customerId: string, pointsLost?: number, db: Db = database.db) => {
      const { subject } = (await database.db.one<{ subject: string }>("select subject from consumer.customers where id = $1", [customerId]))!;
      const { status, body } = await testClient(db, { now: () => now }).as(subject).send("POST", "/me/close", pointsLost === undefined ? undefined : { pointsLost });
      return status === 204 ? status : [body.code, body.points];
    };
    const moved = async (customerId: string) => (await entries(customerId)).map(({ kind, pending, available }) => [kind, pending, available]);
    const looks = () => database.db.query("select 1 from rewards.looks");
    /** Runs the jobs often enough for anything they would take again, and expects that they find nothing to do. */
    const expectQuiet = async (customerId: string) => {
      const [before, judged] = [await moved(customerId), await awards()];
      // A note of when the points were due is let go then.
      now = new Date(Math.max(now.getTime(), Date.parse(due)));
      await settlePoints(services);
      expect([await dueAwards(), await looks()]).toEqual([[], []]);
      for (const hours of [2, 26, 24 * 400]) {
        now = new Date(now.getTime() + hours * 60 * minute);
        // Each booking that is taken gets a transaction.
        let taken = 0;
        const counted = { ...services, db: { ...database.db, transaction: (work) => { taken++; return database.db.transaction(work); } } satisfies Db };
        await awardPoints(counted);
        await settlePoints(counted);
        expect(taken).toBe(0);
      }
      expect([await moved(customerId), await awards(), failures()]).toEqual([before, judged, []]);
    };

    it.each(["Cancelled", "Completed"])("stay lost when a booking with pending points is later %s", async (status) => {
      const { customerId, componentId } = await awarded();
      expect(await close(customerId)).toEqual(["points_would_be_lost", 2_000]);
      expect(await close(customerId, 2_000)).toBe(204);
      await setStatus(componentId, status);
      now = new Date(due);
      await expectQuiet(customerId);
      expect(await moved(customerId)).toEqual([["Pending", 2_000, 0], ["Forfeited", -2_000, 0]]);
      expect(await balance(customerId)).toEqual(none);
    });

    it("leave no debt when some were paid out before and the booking is later cancelled", async () => {
      const { customerId, componentId } = await awarded();
      await settleAt(due);
      expect(await take(customerId, -1_500)).toMatchObject({ ok: true });
      // The booking still holds 2,000, and the customer has 500.
      expect(await close(customerId)).toEqual(["points_would_be_lost", 500]);
      expect(await close(customerId, 500)).toBe(204);
      await setStatus(componentId, "Cancelled");
      await expectQuiet(customerId);
      expect(await balance(customerId)).toEqual(none);
    });

    it("keep a balance below zero as it is, whatever becomes of the booking", async () => {
      const { customerId, componentId } = await awarded();
      await settleAt(due);
      expect(await adjust(services, "staff-1", { customerId, points: -2_300, reason: "Test", componentBookingId: null, mayGoBelowZero: true }, randomUUID())).toMatchObject({ ok: true });
      expect(await close(customerId)).toBe(204);
      await setStatus(componentId, "Cancelled");
      await expectQuiet(customerId);
      expect(await balance(customerId)).toEqual({ ...none, available: -300 });
    });

    it("are not given for a booking that was not judged yet", async () => {
      const customerId = await addMember();
      now = after(1);
      await book(customerId);
      expect(await close(customerId)).toBe(204);
      now = after(12);
      await awardPoints(services);
      expect(await awards()).toEqual([]);
      await expectQuiet(customerId);
    });

    it("are left alone when it was closed before they could be lost", async () => {
      // As accounts were closed until migration 0030.
      const [standing, stopped] = [await awarded(), await awarded()];
      await setStatus(stopped.componentId, "Cancelled");
      await database.db.run("update consumer.customers set status = 'Closed', closed_at = $2 where id = any($1)", [[standing.customerId, stopped.customerId], now]);
      now = new Date(due);
      await settlePoints(services);
      for (const { customerId } of [standing, stopped]) {
        await expectQuiet(customerId);
        expect(await balance(customerId)).toEqual(waiting);
      }
    });

    it("are judged, released or reversed before the closing, or not at all", async () => {
      for (const job of ["award", "release", "reversal"] as const) {
        for (const isClosingFirst of [true, false]) {
          let customerId: string;
          const isAward = job === "award";
          if (isAward) {
            now = after(1);
            customerId = await addMember();
            now = after(2);
            await book(customerId);
            now = after(13);
          } else {
            const found = await awarded();
            customerId = found.customerId;
            if (job === "reversal") await setStatus(found.componentId, "Cancelled");
            else now = new Date(due);
          }
          const had = isAward ? 0 : 2_000;
          const work = [() => close(customerId, had || undefined), () => (isAward ? awardPoints(services) : settlePoints(services))];
          if (!isClosingFirst) work.reverse();
          const all: Promise<unknown>[] = [];
          await database.db.transaction(async (tx) => {
            await tx.run("select 1 from rewards.members where customer_id = $1 for no key update", [customerId]);
            for (const each of work) {
              all.push(each());
              await waitingOnLocks(tx, all.length);
            }
          });
          const results = await Promise.all(all);
          const [reason, answer] = [`${job}, closing first: ${isClosingFirst}`, results[isClosingFirst ? 0 : 1]];
          // A release moves the points and does not change how many there are.
          expect(answer, reason).toEqual(isAward && !isClosingFirst ? ["points_would_be_lost", 2_000] : 204);
          if (answer !== 204) expect(await close(customerId, 2_000)).toBe(204);
          expect(await balance(customerId), reason).toEqual(none);
          const kinds = (await moved(customerId)).map(([kind]) => kind);
          expect(kinds, reason).toEqual({
            award: isClosingFirst ? [] : ["Pending", "Forfeited"], release: isClosingFirst ? ["Pending", "Forfeited"] : ["Pending", "Available", "Forfeited"],
            reversal: isClosingFirst ? ["Pending", "Forfeited"] : ["Pending", "Reversed"],
          }[job]);
          await expectQuiet(customerId);
          await database.db.run("truncate booking.checkout_sessions, rewards.full_looks, rewards.members cascade");
        }
      }
    });
  });

  it("keep their awards, entries and bookings through the retention sweep", async () => {
    const [settled, stillPending] = [await awarded(), await awarded({ facts: null })];
    const nothing = await awarded({ currency: "NZD" });
    await settleAt(due);
    const abandoned = paidCheckout(settled.customerId);
    Object.assign(abandoned, { status: "ReadyForPayment", payments: [] });
    await saveCheckout(database.db, abandoned);
    await database.db.run("update consumer.customers set status = 'Closed', closed_at = $2 where id = $1", [settled.customerId, now]);
    const kept = async () => ({
      awards: await awards(), entries: await Promise.all([settled, stillPending].map(({ customerId }) => entries(customerId))), due: await dueAwards(),
      bookings: (await database.db.query<{ id: string }>("select id from booking.component_bookings where id <> $1 order by id", [abandoned.components[0]!.id])).map(({ id }) => id),
    });
    const before = await kept();
    expect([before.awards.length, before.entries.map((list) => list.length), before.due.length, before.bookings.length]).toEqual([3, [2, 1], 1, 3]);
    await sweepRetention({ db: database.db, now: () => new Date("2040-01-01T00:00:00Z"), files: new MemoryFiles() });
    expect(await kept()).toEqual(before);
    expect(await loadCheckout(database.db, abandoned.id)).toBeUndefined();
    expect((await loadCheckout(database.db, nothing.checkout.id))!.status).toBe("Completed");
    expect(await database.db.query("select 1 from retention.retention_deletion_receipts where failure_count > 0")).toEqual([]);
    expect(failures()).toEqual([]);
  });
});
