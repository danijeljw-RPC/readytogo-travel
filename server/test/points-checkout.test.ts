import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkBookings } from "../src/booking/checks.ts";
import { findLostOrders } from "../src/booking/lost-orders.ts";
import { settleOutcome } from "../src/booking/outcomes.ts";
import { payRefund } from "../src/booking/refunds.ts";
import { enqueueCheck, loadCheckout, saveCheckout } from "../src/booking/store.ts";
import { sweepCheckouts } from "../src/booking/sweep.ts";
import { issueCoupon } from "../src/coupons/coupons.ts";
import { StaleCheckout } from "../src/booking/stale.ts";
import type { Db } from "../src/lib/db.ts";
import { sweepRetention } from "../src/retention/sweep.ts";
import { awardPoints } from "../src/rewards/earn.ts";
import { adjust, exposure, reservedAudOf } from "../src/rewards/ledger.ts";
import { pointsOptions } from "../src/rewards/checkout-points.ts";
import { leave } from "../src/rewards/members.ts";
import { requestPayout, sendCode } from "../src/rewards/payouts.ts";
import { giveBack, hasPointsHeld, holdPoints, makeVoucher as makeVoucherFor, requireHeld, sweepRedemptions } from "../src/rewards/redemptions.ts";
import { lockWaits } from "./database.ts";
import { MemoryFiles } from "./files.ts";
import { useDatabase } from "./harness.ts";
import { type JourneyCheckout, startJourney } from "./journey.ts";
import {
  actionsOf, bookHotel, codeOf, customerIdOf, emptyTables, givePoints, joinProgramme, listVouchers, makeVoucher, type Member, type MemberOptions, Nuitee, prebook, setUpProgramme, startMember,
} from "./points-at-checkout.ts";

describe("points at checkout", () => {
  const database = useDatabase();
  let nuitee: Nuitee;
  let logged: unknown[][];
  beforeEach(async () => {
    await database.db.run(emptyTables);
    await setUpProgramme(database.db);
    nuitee = new Nuitee();
    logged = [];
    for (const level of ["log", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...line) => { logged.push(line); });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    const codes = await database.db.query<{ code: string; status: string }>("select voucher_code as code, status from rewards.redemptions");
    for (const { code, status } of codes) {
      // Whatever a test did, points are only back once the voucher is off, and its code is nowhere in the logs.
      if (status === "Returned") expect(nuitee.find(code)?.status ?? "none").not.toBe("active");
      expect(JSON.stringify(logged)).not.toContain(code);
    }
    const [wrong] = await database.db.query("select customer_id from rewards.entries group by customer_id having sum(available) < 0 or sum(reserved) < 0");
    expect(wrong).toBeUndefined();
  });

  const start = (options?: MemberOptions) => startMember(database.db, nuitee, options);
  const setValue = (pointsPerAud: number) => database.db.run(
    "insert into rewards.point_values (request_id, points_per_aud, reason, created_by, created_at) values (gen_random_uuid(), $1, 'Changed', 'staff-1', '2026-12-28T08:00:00Z')", [pointsPerAud]);
  const setSmallest = (points: number | null) => database.db.run(
    "insert into rewards.redemption_settings (request_id, minimum_points, reason, created_by, created_at) values (gen_random_uuid(), $1, 'Changed', 'staff-1', '2026-12-28T08:00:00Z')", [points]);
  /** Ready to pay with points on it. */
  const ready = async (points = 2000, options?: MemberOptions): Promise<Member> => {
    const member = await start(options);
    const chosen = await member.choose(points);
    expect(chosen.status, JSON.stringify(chosen.body)).toBe(200);
    await member.accept();
    return member;
  };
  const pageOf = ({ body }: { body: any }) => new URL(body.paymentSession.paymentUrl).pathname;
  const open = async (points?: number, options?: MemberOptions) => {
    const member = await ready(points, options);
    const reply = await member.pay();
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    return { ...member, page: pageOf(reply) };
  };
  const [held, taken, released] = [["Reserved", -2000, 2000], ["Redeemed", 0, -2000], ["Released", 2000, -2000]];

  describe("what can be used", () => {
    it("says how many there are, what they are worth, and the smallest and largest number", async () => {
      const { look } = await start();
      expect(await look()).toEqual({ canUse: true, reasonCode: null, balance: 5000, value: 50, pointsPerAud: 100, smallest: 100, largest: 5000, step: 1 });
    });

    it.each([
      // AUD 1.00 is left to pay by card.
      [100_000, 100, 100, { smallest: 100, largest: 73_381, step: 1 }],
      // An odd number is half a cent.
      [5001, 200, 101, { smallest: 102, largest: 5000, step: 2 }],
      [5000, 3, 100, { smallest: 102, largest: 2199, step: 3 }],
      [5000, 30, 100, { smallest: 102, largest: 4998, step: 3 }],
      [5000.999, 100, 5000, { smallest: 5000, largest: 5000, step: 1 }],
    ])("works out the limits for %s points at %s for A$1 and at least %s", async (points, pointsPerAud, smallest, expected) => {
      const { look } = await start({ points });
      await setValue(pointsPerAud);
      await setSmallest(smallest);
      expect(await look()).toMatchObject({ canUse: true, ...expected });
    });

    it.each([
      ["points_off", async (member: Member) => { member.app.services.pointsAtCheckoutEnabled = false; }],
      ["points_off", async (member: Member) => { member.app.services.rewardsEnabled = false; }],
      ["points_off", () => setSmallest(null)],
      ["points_off", () => database.db.run("truncate rewards.point_values cascade")],
      ["points_too_few", () => setSmallest(5001)],
      ["points_not_a_member", (member: Member) => leave(member.app.services, member.customerId)],
      ["points_change_not_allowed", (member: Member) => member.pay()],
    ] as [string, (member: Member) => Promise<unknown>][])("says why there are none to use: %s", async (reasonCode, change) => {
      const member = await start();
      await change(member);
      expect(await member.look()).toMatchObject({ canUse: false, reasonCode, smallest: null, largest: null, step: null });
      const refused = await member.choose(2000);
      expect(refused.body.code).toBe(reasonCode);
      expect(refused.status).toBe(reasonCode === "points_off" ? 404 : 409);
      expect((await member.app.get(member.checkout)).currentRevision).toMatchObject({ points: null, discount: 0 });
    });

    it("has none for somebody who never joined", async () => {
      const { look, choose } = await start({ isMember: false });
      expect(await look()).toMatchObject({ canUse: false, reasonCode: "points_not_a_member", balance: 0 });
      expect(codeOf(await choose(100))).toEqual([409, "points_not_a_member"]);
    });
  });

  describe("choosing", () => {
    it("takes the value off after a new acceptance, and gives the price back, without holding a point or asking Nuitée", async () => {
      const { app, checkout, choose, accept, moved } = await start();
      const chosen = await choose(2000);
      expect(chosen.status).toBe(200);
      expect(chosen.body).toMatchObject({
        status: "AwaitingAcceptance", acceptance: null,
        currentRevision: { number: 2, price: 734.81, discount: 20, couponCode: null, points: 2000, total: 714.81, components: [{ minimumTotal: 734.81 }] },
      });
      expect(await app.get(checkout)).toEqual(chosen.body);
      await accept();
      // The same again changes nothing, not even an acceptance.
      expect((await choose(2000)).body).toMatchObject({ status: "ReadyForPayment", acceptance: { acceptedTotal: 714.81 }, currentRevision: { number: 2 } });
      expect((await choose(2100)).body).toMatchObject({ status: "AwaitingAcceptance", currentRevision: { number: 3, points: 2100, discount: 21, total: 713.81 } });
      const removed = await choose(null);
      expect(removed.body).toMatchObject({ acceptance: null, currentRevision: { number: 4, points: null, discount: 0, total: 734.81 } });
      expect((await choose(null)).body).toEqual(removed.body);
      expect(await moved()).toEqual([]);
      expect(app.supplier.count(makeVoucher)).toBe(0);
    });

    it.each([
      [99, 409, "points_too_few"], [5001, 409, "points_too_many"], [0, 400, "points_invalid"], [-100, 400, "points_invalid"],
    ])("refuses %s points", async (points, status, code) => {
      const { choose } = await start();
      expect(codeOf(await choose(points))).toEqual([status, code]);
    });

    it.each([2000.5, "2000", true, 2 ** 53])("does not read %s as a number of points", async (points) => {
      expect((await (await start()).choose(points)).status).toBe(400);
    });

    it("leaves exactly AUD 1.00 to pay by card, and not a cent less", async () => {
      const { choose } = await start({ points: 100_000 });
      expect(codeOf(await choose(73_382))).toEqual([409, "points_exceed_price"]);
      expect((await choose(73_381)).body.currentRevision).toMatchObject({ discount: 733.81, total: 1 });
    });

    it("refuses a number that is not worth whole cents", async () => {
      const { choose } = await start();
      await setValue(200);
      expect(codeOf(await choose(2001))).toEqual([409, "points_not_whole_cents"]);
      expect((await choose(2002)).body.currentRevision).toMatchObject({ points: 2002, discount: 10.01, total: 724.8 });
    });

    it("counts no part of a point", async () => {
      const { choose } = await start({ points: 1999.999 });
      expect(codeOf(await choose(2000))).toEqual([409, "points_too_many"]);
      expect((await choose(1999)).status).toBe(200);
    });

    it("keeps a coupon and points apart, and takes neither off for the other", async () => {
      const member = await start();
      const { app, checkout, choose, look } = member;
      const issued = await issueCoupon(app.services, "staff-1", {
        customerId: null, benefit: { kind: "fixed_amount", value: 10 }, minimumSpend: 0, startsOn: "2026-12-01", endsOn: "2027-06-30", usageLimit: 1, budget: null,
        reason: "Late", terms: "One.", checkoutId: null, supportTicketId: null,
      }, randomUUID());
      const code = (issued as { coupon: { code: string } }).coupon.code;
      const put = (value: string | null) => app.send("PUT", `/checkouts/${checkout.id}/coupon`, { code: value });
      await choose(2000);
      expect(codeOf(await put(code))).toEqual([409, "coupon_with_points"]);
      expect((await put(null)).body.currentRevision).toMatchObject({ points: 2000, discount: 20 });
      await choose(null);
      expect((await put(code)).status).toBe(200);
      expect(codeOf(await choose(2000))).toEqual([409, "points_with_coupon"]);
      expect((await choose(null)).body.currentRevision).toMatchObject({ couponCode: code, discount: 10, points: null });
      expect(await look()).toMatchObject({ canUse: false, reasonCode: "points_with_coupon" });
    });

    it("is only for one hotel from Nuitée in AUD", async () => {
      const refusal = [409, "points_not_for_this_booking"];
      for (const options of [{}, { duffel: true }]) {
        const app = startJourney(database.db, options);
        const checkout = await app.acceptOffer(false);
        const customerId = await customerIdOf(database.db, app.subject);
        await joinProgramme(database.db, customerId);
        await givePoints(database.db, customerId, 5000);
        const { choose, look } = actionsOf(database.db, app, checkout, customerId);
        expect(codeOf(await choose(2000))).toEqual(refusal);
        expect(await look()).toMatchObject({ canUse: false, reasonCode: refusal[1] });
      }
      const { choose } = await start();
      await database.db.run("update booking.checkout_revisions set transaction_currency = 'NZD'");
      expect(codeOf(await choose(2000))).toEqual(refusal);
    });

    it("needs a key, a body, and the customer's own checkout", async () => {
      const [{ app, checkout, choose }, other] = [await start(), await start()];
      const path = `/checkouts/${checkout.id}/points`;
      expect(codeOf(await app.customer.send("PUT", path, { points: 2000 }))).toEqual([400, "idempotency_key_required"]);
      for (const body of [{}, { points: 2000, amount: 20 }]) expect((await app.send("PUT", path, body)).status).toBe(400);
      expect(codeOf(await other.app.send("PUT", path, { points: 2000 }))).toEqual([404, "checkout_not_found"]);
      expect(codeOf(await other.app.send("GET", path))).toEqual([404, "checkout_not_found"]);
      for (const method of ["GET", "PUT"]) expect((await app.everyone.send(method, path, method === "PUT" ? { points: 2000 } : undefined, { "idempotency-key": "k" })).status).toBe(401);
      expect((await choose(2000, "same")).status).toBe(200);
      expect(codeOf(await choose(2001, "same"))).toEqual([409, "idempotency_conflict"]);
    });

    it("applies once however many requests arrive together", async () => {
      const { app, checkout, choose } = await start();
      expect((await Promise.all([1, 2, 3].map(() => choose(2000)))).map(({ status }) => status)).toEqual([200, 200, 200]);
      expect((await app.get(checkout)).currentRevision).toMatchObject({ number: 2, total: 714.81 });
    });
  });

  describe("opening payment", () => {
    it("holds the points, makes a voucher of exactly their value for one use, and charges the rest", async () => {
      const { app, checkout, balance, moved, redemptions, customerId } = await open();
      expect(await moved()).toEqual([held]);
      expect(await balance()).toEqual({ available: 3000, pending: 0, reserved: 2000 });
      const [redemption] = await redemptions();
      expect(redemption).toMatchObject({ status: "Held", customer_id: customerId, points: 2000, points_per_aud: 100, amount: 20, supplier_voucher_id: 5000, component_booking_id: checkout.componentId });
      expect(redemption!.voucher_code).toMatch(/^RTGP-[2-9A-HJ-NP-Z]{10}$/);
      expect(app.supplier.last(makeVoucher).body).toEqual({
        voucher_code: redemption!.voucher_code, discount_type: "fixed_amount", discount_value: 20, maximum_discount_amount: 20, minimum_spend: 1, currency: "AUD", usages_limit: 1,
        // Until the last moment that the booking can still be made: a day after the price is no longer held.
        validity_start: "2026-12-27", validity_end: "2026-12-30", status: "active", description: "RTGT points", terms_and_conditions: "For one booking.",
      });
      expect(app.supplier.last(prebook).body.voucherCode).toBe(redemption!.voucher_code);
      const body = await app.get(checkout);
      expect(body).toMatchObject({ status: "PaymentPending", payments: [{ amount: 714.81 }], components: [{ points: { used: 2000, value: 20, returned: 0, isReturning: false } }] });
      const everything = await Promise.all([`/checkouts/${checkout.id}`, `/checkouts/${checkout.id}/history`, "/me/rewards/activity"].map((path) => app.ok("GET", path)));
      const records = await database.db.query("select response_body from booking.idempotency_records");
      expect(JSON.stringify([body, everything, records])).not.toContain(redemption!.voucher_code);
    });

    it("opens one payment for a request sent twice at once", async () => {
      const { app, checkout, pay, moved } = await ready();
      const replies = await Promise.all([pay("same"), pay("same"), pay()]);
      for (const { status } of replies) expect([200, 202]).toContain(status);
      expect((await pay("same")).body.paymentSession.paymentUrl).toContain("/pay/");
      expect([app.supplier.count(makeVoucher), app.supplier.count(prebook)]).toEqual([1, 1]);
      expect((await app.get(checkout)).payments).toHaveLength(1);
      expect(await moved()).toEqual([held]);
    });

    it("lowers the points to what is left when another checkout took them, and asks again", async () => {
      const first = await ready(3000);
      const checkout: JourneyCheckout = await first.app.acceptOffer(true);
      const second = actionsOf(database.db, first.app, checkout, first.customerId);
      await second.choose(3000);
      await second.accept();
      const replies = await Promise.all([first.pay(), second.pay()]);
      expect(replies.map(({ status }) => status).sort()).toEqual([200, 409]);
      const lost = replies[0]!.status === 409 ? first : second;
      expect(codeOf(replies.find(({ status }) => status === 409)!)).toEqual([409, "price_acceptance_required"]);
      expect(await first.balance()).toEqual({ available: 2000, pending: 0, reserved: 3000 });
      expect(replies.find(({ status }) => status === 409)!.body.checkout.currentRevision).toMatchObject({ number: 3, points: 2000, total: 714.81 });
      await lost.accept();
      expect((await lost.pay()).status).toBe(200);
      expect(await first.balance()).toEqual({ available: 0, pending: 0, reserved: 5000 });
      expect(nuitee.vouchers.map(({ amount }) => amount).sort()).toEqual([20, 30]);
    });

    it.each([
      ["switched off", async (member: Member) => { member.app.services.pointsAtCheckoutEnabled = false; }, null, 734.81],
      ["left", (member: Member) => leave(member.app.services, member.customerId), null, 734.81],
      ["the smallest number was raised", () => setSmallest(2001), null, 734.81],
      ["points were taken away", (member: Member) => givePoints(database.db, member.customerId, -3500), 1500, 719.81],
      ["too few are left", (member: Member) => givePoints(database.db, member.customerId, -4950), null, 734.81],
    ] as [string, (member: Member) => Promise<unknown>, number | null, number][])("opens nothing and asks for the new total after this: %s", async (_, change, points, total) => {
      const member = await ready();
      await change(member);
      const reply = await member.pay();
      expect(codeOf(reply)).toEqual([409, "price_acceptance_required"]);
      expect(await member.app.get(member.checkout)).toMatchObject({ status: "AwaitingAcceptance", acceptance: null, payments: [], currentRevision: { number: 3, points, total } });
      expect(await member.moved()).toEqual([]);
      expect(member.app.supplier.count(prebook) + member.app.supplier.count(makeVoucher)).toBe(0);
    });

    it("keeps the value of a point that was accepted, and uses the new one for a new choice", async () => {
      const member = await ready();
      await setValue(200);
      expect((await member.pay()).status).toBe(200);
      expect((await member.redemptions())[0]).toMatchObject({ points: 2000, points_per_aud: 100, amount: 20 });
      const other = await start();
      expect((await other.choose(2000)).body.currentRevision).toMatchObject({ discount: 10, total: 724.81 });
    });

    it("asks again when the value of a point changed and the same number is chosen", async () => {
      const { choose } = await ready();
      await setValue(200);
      expect((await choose(2000)).body).toMatchObject({ status: "AwaitingAcceptance", currentRevision: { number: 3, points: 2000, discount: 10, total: 724.81 } });
    });

    it.each([[750, 2000, 730], [700, 2000, 680], [15.5, 1450, 1], [1.5, null, 1.5]])(
      "asks again when the price became %s, with as many points as fit", async (price, points, total) => {
        const { app, checkout, pay, accept, balance } = await ready();
        nuitee.price = price;
        expect(codeOf(await pay())).toEqual([409, "price_acceptance_required"]);
        expect(await app.get(checkout)).toMatchObject({ status: "AwaitingAcceptance", payments: [], currentRevision: { points, total } });
        expect(await balance()).toEqual({ available: 5000, pending: 0, reserved: 0 });
        await accept();
        expect((await pay()).status).toBe(200);
        expect(app.supplier.paidAmount).toBe(Math.round(total * 100));
      });

    it.each([734.81, 714.8, 714.82])("opens nothing when Nuitée would charge %s, and asks for the full price", async (sellingPriceToUser) => {
      const { app, checkout, pay, moved, balance } = await ready();
      app.supplier.answer(prebook, async () => {
        const { data } = await nuitee.hold(app.supplier).json() as { data: object };
        return Response.json({ data: { ...data, sellingPriceToUser } });
      });
      expect(codeOf(await pay())).toEqual([409, "price_acceptance_required"]);
      expect(await app.get(checkout)).toMatchObject({ status: "AwaitingAcceptance", payments: [], currentRevision: { points: null, total: 734.81 } });
      expect(await moved()).toEqual([held, released]);
      expect(await balance()).toEqual({ available: 5000, pending: 0, reserved: 0 });
      expect(nuitee.vouchers).toMatchObject([{ status: "inactive" }]);
    });

    it.each(["an outage", "a refusal"])("gives the points back after %s at the hold, and starts afresh", async (problem) => {
      const { app, pay, moved } = await ready();
      if (problem === "an outage") app.supplier.fail(prebook);
      else app.supplier.reply(prebook, { error: { code: 4001, description: "no" } }, 400);
      expect(codeOf(await pay("same"))).toEqual(problem === "an outage" ? [502, "supplier_unavailable"] : [400, "supplier_rejected_details"]);
      expect(await moved()).toEqual([held, released]);
      app.supplier.answer(prebook, async () => nuitee.hold(app.supplier));
      expect((await pay("same")).status).toBe(200);
      expect(await moved()).toEqual([held, released, held]);
      // The old voucher is off, so the room is held with a new one.
      expect(nuitee.vouchers.map(({ status }) => status)).toEqual(["inactive", "active"]);
      expect(app.supplier.last(prebook).body.voucherCode).toBe(nuitee.vouchers[1]!.code);
    });

    it("gives the points back when they are taken off while Nuitée answers", async () => {
      const { app, checkout, pay, choose, moved } = await ready();
      app.supplier.answer(prebook, async () => {
        expect((await choose(null)).status).toBe(200);
        return nuitee.hold(app.supplier);
      });
      expect(codeOf(await pay())).toEqual([409, "price_acceptance_required"]);
      expect((await app.get(checkout)).payments).toEqual([]);
      expect(await moved()).toEqual([held, released]);
    });
  });

  describe("an answer that is lost", () => {
    it("finds a voucher that was made after all, and uses it", async () => {
      const { app, pay, redemptions } = await ready();
      app.supplier.answer(makeVoucher, async () => {
        nuitee.make(app.supplier);
        throw new TypeError("connection reset");
      });
      expect((await pay()).status).toBe(200);
      expect(app.supplier.count(listVouchers)).toBe(1);
      expect(nuitee.vouchers).toHaveLength(1);
      expect((await redemptions())[0]).toMatchObject({ status: "Held", supplier_voucher_id: 5000 });
    });

    it("keeps the points until it is certain that no voucher was made", async () => {
      const { app, pay, moved, redemptions } = await ready();
      app.supplier.fail(makeVoucher);
      expect(codeOf(await pay())).toEqual([502, "supplier_unavailable"]);
      expect(await moved()).toEqual([held]);
      expect(await redemptions()).toMatchObject([{ status: "Returning" }]);
      expect(codeOf(await pay())).toEqual([409, "points_on_their_way_back"]);
      app.advance(4);
      await sweepRedemptions(app.services);
      expect(await moved()).toEqual([held]);
      app.advance(2);
      await sweepRedemptions(app.services);
      expect(await moved()).toEqual([held, released]);
      app.supplier.answer(makeVoucher, async () => nuitee.make(app.supplier));
      expect((await pay()).status).toBe(200);
    });

    it("switches a voucher off that shows up late", async () => {
      const { app, pay, moved } = await ready();
      app.supplier.fail(makeVoucher);
      await pay();
      nuitee.make(app.supplier);
      await sweepRedemptions(app.services);
      expect(nuitee.vouchers).toMatchObject([{ status: "inactive" }]);
      expect(await moved()).toEqual([held, released]);
    });

    it.each([400, 401])("gives the points back at once when Nuitée refuses to make one (%s)", async (status) => {
      const { app, pay, moved, redemptions } = await ready();
      app.supplier.reply(makeVoucher, { error: { code: 1, description: "no" } }, status);
      expect(codeOf(await pay())).toEqual([502, "supplier_unavailable"]);
      expect(await moved()).toEqual([held, released]);
      expect(await redemptions()).toMatchObject([{ status: "Returned", supplier_voucher_id: null }]);
      expect(app.supplier.count(listVouchers)).toBe(0);
    });

    it.each([true, false])("asks again for a voucher that was refused, and knows what came of it (made: %s)", async (isMade) => {
      const { app, checkout, moved } = await ready();
      const hold = async () => {
        const held = await holdPoints(app.services, (await loadCheckout(database.db, checkout.id))!);
        if (held.outcome !== "Held") throw new Error(held.outcome);
        return held.redemption;
      };
      const refuse = () => app.supplier.reply(makeVoucher, { error: { code: 1, description: "no" } }, 400);
      refuse();
      expect(await makeVoucherFor(app.services, await hold())).toBe(false);
      if (isMade) {
        // Made, but neither the answer nor the lookup comes through.
        app.supplier.answer(makeVoucher, async () => { nuitee.make(app.supplier); throw new TypeError("connection reset"); });
        app.supplier.fail(listVouchers);
      }
      expect(await makeVoucherFor(app.services, await hold())).toBe(false);
      await giveBack(app.services, await hold());
      expect(await moved()).toEqual(isMade ? [held] : [held, released]);
      nuitee.connect(app);
      await sweepRedemptions(app.services);
      expect(nuitee.vouchers.map(({ status }) => status)).toEqual(isMade ? ["inactive"] : []);
      expect(await moved()).toEqual([held, released]);
    });

    it("keeps the points while the voucher cannot be switched off, tells staff once, and closes their case in the end", async () => {
      const { app, pay, moved, look } = await ready();
      app.supplier.fail(prebook);
      nuitee.isDown = true;
      await pay();
      expect(await moved()).toEqual([held]);
      const cases = () => database.db.query("select category, reason, resolved_at is not null as \"isResolved\" from booking.operational_cases");
      for (let minute = 0; minute < 59; minute += 10) {
        app.advance(minute === 0 ? 0 : 10);
        await sweepRedemptions(app.services);
      }
      expect(await cases()).toEqual([]);
      for (let run = 0; run < 2; run++) {
        app.advance(20);
        await sweepRedemptions(app.services);
      }
      expect(await cases()).toEqual([{ category: "Points", reason: "points_not_given_back", isResolved: false }]);
      expect(await moved()).toEqual([held]);
      nuitee.isDown = false;
      app.advance(1);
      await sweepRedemptions(app.services);
      expect(await moved()).toEqual([held, released]);
      expect(await cases()).toMatchObject([{ isResolved: true }]);
      await sweepRedemptions(app.services);
      expect(await moved()).toEqual([held, released]);
      expect(await look()).toMatchObject({ balance: 5000 });
    });

    it("counts a voucher that is gone as off", async () => {
      const { app, pay, moved } = await ready();
      app.supplier.fail(prebook);
      nuitee.beforeSwitch = async () => { nuitee.vouchers.length = 0; };
      await pay();
      expect(await moved()).toEqual([held, released]);
    });

    it("gives points back once however many try at the same time", async () => {
      const { app, pay, moved } = await ready();
      app.supplier.fail(prebook);
      nuitee.isDown = true;
      await pay();
      nuitee.isDown = false;
      await Promise.all([1, 2, 3].map(() => sweepRedemptions(app.services)));
      app.advance(2);
      await Promise.all([1, 2, 3].map(() => sweepRedemptions(app.services)));
      expect(await moved()).toEqual([held, released]);
    });
  });

  describe("points follow the booking", () => {
    it("are taken once it is confirmed", async () => {
      const { app, checkout, page, moved, balance, redemptions } = await open();
      expect((await app.ok("POST", `${page}/complete`)).status).toBe("confirmed");
      expect(await moved()).toEqual([held, taken]);
      expect(await balance()).toEqual({ available: 3000, pending: 0, reserved: 0 });
      expect((await redemptions())[0]).toMatchObject({ status: "Taken" });
      expect((await app.get(checkout)).components[0].points).toEqual({ used: 2000, value: 20, returned: 0, isReturning: false });
      expect((await app.ok("GET", "/me/rewards/activity")).items.slice(0, 2)).toMatchObject([
        { kind: "Redeemed", points: 0, booking: { checkoutId: checkout.id } }, { kind: "Reserved", points: -2000, booking: { checkoutId: checkout.id } }]);
      await sweepRedemptions(app.services);
      expect(nuitee.vouchers).toMatchObject([{ status: "active", uses: 1 }]);
    });

    it.each([["is off", 40033], ["is used up", 40036]])("go back when the voucher %s at booking, and nothing is owed", async (_, code) => {
      const { app, checkout, page, moved } = await open();
      app.supplier.paymentStatus = "requires_capture";
      if (code === 40033) nuitee.vouchers[0]!.status = "inactive";
      else nuitee.vouchers[0]!.uses = 1;
      expect((await app.ok("POST", `${page}/complete`)).status).toBe("failed");
      expect(await app.get(checkout)).toMatchObject({
        status: "Failed", payments: [{ status: "Failed", refundedAmount: 0 }], components: [{ status: "Failed", failureCode: "supplier_declined_booking", refund: null, points: { used: 2000 } }],
      });
      expect(await payRefund(app.services, checkout.id, checkout.componentId, 714.81, "staff-1")).toBe("refund_not_owed");
      expect(await database.db.query("select 1 from booking.booking_recovery_cases")).toEqual([]);
      await sweepRedemptions(app.services);
      expect(await moved()).toEqual([held, released]);
      expect((await app.get(checkout)).components[0].points).toEqual({ used: 2000, value: 20, returned: 2000, isReturning: false });
    });

    it.each(["gives up", "lets the time run out"])("go back when the customer %s", async (how) => {
      const { app, page, moved, choose } = await open();
      app.supplier.paymentStatus = "requires_payment_method";
      if (how === "gives up") await app.ok("POST", `${page}/cancel`);
      else {
        app.advance(46);
        await sweepCheckouts(app.services);
        await sweepRedemptions(app.services);
      }
      expect(await moved()).toEqual([held, released]);
      expect(codeOf(await choose(null))).toEqual([409, "points_change_not_allowed"]);
    });

    it.each([
      ["succeeded", 714.81, "RefundRequired"], ["requires_capture", null, "OutcomeUnknown"],
    ])("are gone for an old form that is paid late, so nothing is booked, and a payment that is %s owes %s", async (status, amount, payment) => {
      const { app, checkout, page, moved } = await open();
      app.supplier.paymentStatus = "requires_payment_method";
      await app.ok("POST", `${page}/cancel`);
      app.supplier.paymentStatus = status;
      expect((await app.ok("POST", `${page}/complete`)).status).toBe("support");
      expect(app.supplier.count(bookHotel)).toBe(0);
      expect(await app.get(checkout)).toMatchObject({ components: [{ status: "RefundRequired", failureCode: "points_already_returned", refund: { amount } }], payments: [{ status: payment }] });
      await sweepRedemptions(app.services);
      expect(await moved()).toEqual([held, released]);
    });

    it("stay held while nobody knows, and go either way later", async () => {
      for (const ending of ["CONFIRMED", "FAILED"]) {
        const { app, checkout, page, moved } = await open();
        let reply: any;
        const say = (status: string) => app.supplier.reply(`GET /v3.0/bookings/${reply.data.bookingId}`, { data: { ...reply.data, status } });
        app.supplier.answer(bookHotel, async () => {
          reply = await nuitee.book(app.supplier).json();
          say("SOMETHING");
          return Response.json({ data: { ...reply.data, status: "SOMETHING" } });
        });
        await app.ok("POST", `${page}/complete`);
        app.advance(6 * 60);
        await sweepCheckouts(app.services);
        await sweepRedemptions(app.services);
        expect(await moved()).toEqual([held]);
        say(ending);
        await app.ok("POST", `/checkouts/${checkout.id}/recover`, {});
        await sweepRedemptions(app.services);
        expect(await moved()).toEqual([held, ending === "CONFIRMED" ? taken : released]);
      }
    });

    it("stay held after a lost answer", async () => {
      const { app, checkout, page, moved } = await open();
      app.supplier.fail(bookHotel);
      app.supplier.reply("GET /v3.0/bookings", { data: [] });
      await app.ok("POST", `${page}/complete`);
      expect((await app.get(checkout)).status).toBe("RequiresSupport");
      app.advance(26 * 60);
      await sweepCheckouts(app.services);
      await sweepRedemptions(app.services);
      expect(await moved()).toEqual([held]);
    });

    const lost = async (options?: MemberOptions) => {
      const member = await open(2000, options);
      const { app, page } = member;
      app.supplier.answer(bookHotel, async () => { nuitee.book(app.supplier); throw new TypeError("connection reset"); });
      app.supplier.fail("GET /v3.0/bookings");
      await app.ok("POST", `${page}/complete`);
      return member;
    };

    it("are taken when a booking whose answer was lost turns up later", async () => {
      const { app, checkout, moved } = await lost();
      expect(await moved()).toEqual([held]);
      app.supplier.reply("GET /v3.0/bookings", { data: [{ bookingId: "hotel-booking-1" }] });
      app.advance(1);
      await findLostOrders(app.services);
      expect(await app.get(checkout)).toMatchObject({ status: "Completed", components: [{ status: "Confirmed" }], payments: [{ status: "Captured" }] });
      expect(await moved()).toEqual([held, taken]);
    });

    it("follow what staff say of a booking that stays unknown", async () => {
      const { app, checkout, moved, customerId } = await lost();
      app.supplier.reply("GET /v3.0/bookings", { data: [] });
      expect(await settleOutcome(app.services, "staff-1", checkout.id, checkout.componentId, { reference: null, note: "The hotel has nothing" })).toBeNull();
      await sweepRedemptions(app.services);
      expect(await moved()).toEqual([held, released]);
      expect(nuitee.vouchers[0]).toMatchObject({ status: "inactive" });
      expect(await hasPointsHeld(database.db, customerId)).toBe(false);
      const other = await lost();
      other.app.supplier.reply("GET /v3.0/bookings", { data: [] });
      expect(await settleOutcome(other.app.services, "staff-1", other.checkout.id, other.checkout.componentId, { reference: "hotel-booking-2", note: "By phone" })).toBeNull();
      expect(await other.moved()).toEqual([held, taken]);
    });

    it.each([["requires_payment_method", "Expired", [released]], ["succeeded", "RequiresSupport", []]])("end once a payment that could not be checked for a day is %s", async (status, _, moves) => {
      const { app, checkout, page, moved } = await open();
      app.supplier.fail("POST /config");
      const day = async (hours: number) => {
        for (let hour = 0; hour < hours; hour++) {
          app.advance(60);
          await sweepCheckouts(app.services);
          await sweepRedemptions(app.services);
        }
      };
      await day(20);
      expect(await moved()).toEqual([held]);
      if (moves.length > 0) {
        // It answers again in time.
        app.supplier.reply("POST /config", { provider: { origin: "stripe" }, publicKey: "pk_test_example" });
        app.supplier.paymentStatus = status;
        await day(1);
        expect((await app.get(checkout)).status).toBe("Expired");
      } else {
        await day(8);
        expect(await app.get(checkout)).toMatchObject({ status: "RequiresSupport", payments: [{ status: "OutcomeUnknown" }] });
        expect(await database.db.query("select reason from booking.booking_recovery_cases")).toEqual([{ reason: "payment_outcome_unknown" }]);
        expect(await pointCases()).toEqual([{ reason: "points_held_for_long", open: true }]);
        expect(await moved()).toEqual([held]);
        expect(await settleOutcome(app.services, "staff-1", checkout.id, checkout.componentId, { reference: null, note: "Never paid" })).toBeNull();
        expect((await app.get(checkout)).components[0]).toMatchObject({ refund: { amount: null } });
        await sweepRedemptions(app.services);
        expect(await pointCases()).toEqual([{ reason: "points_held_for_long", open: false }]);
      }
      expect(await moved()).toEqual([held, released]);
      expect(page).toBeTruthy();
    });
    const pointCases = () => database.db.query("select reason, resolved_at is null as open from booking.operational_cases where category = 'Points'");

    it("open a case once when they are held for longer than a day, which closes when they are taken", async () => {
      const { app, moved } = await lost();
      app.advance(23 * 60);
      await sweepRedemptions(app.services);
      expect(await pointCases()).toEqual([]);
      app.advance(2 * 60);
      await sweepRedemptions(app.services);
      await sweepRedemptions(app.services);
      expect(await pointCases()).toEqual([{ reason: "points_held_for_long", open: true }]);
      const [{ id }] = await database.db.query<{ id: string }>("select id from booking.component_bookings") as [{ id: string }];
      const [checkout] = await database.db.query<{ id: string }>("select id from booking.checkout_sessions") as [{ id: string }];
      expect(await settleOutcome(app.services, "staff-1", checkout.id, id, { reference: "hotel-booking-1", note: "By phone" })).toBeNull();
      expect(await moved()).toEqual([held, taken]);
      expect(await pointCases()).toEqual([{ reason: "points_held_for_long", open: false }]);
    });

    it("are not shown on a booking that was paid in full after they were taken off", async () => {
      const { app, checkout, choose, accept, pay } = await ready();
      app.supplier.fail(prebook);
      await pay();
      nuitee.connect(app);
      await choose(null);
      await accept();
      await app.ok("POST", `${pageOf(await pay())}/complete`);
      expect(await app.get(checkout)).toMatchObject({ status: "Completed", currentRevision: { points: null, total: 734.81 }, components: [{ points: null }] });
    });

    it("go on being taken and given back while the switch is off", async () => {
      const [booked, dropped] = [await open(), await open()];
      for (const { app } of [booked, dropped]) app.services.pointsAtCheckoutEnabled = app.services.rewardsEnabled = false;
      expect((await booked.app.ok("POST", `${booked.page}/complete`)).status).toBe("confirmed");
      expect(await booked.moved()).toEqual([held, taken]);
      dropped.app.supplier.paymentStatus = "requires_payment_method";
      await dropped.app.ok("POST", `${dropped.page}/cancel`);
      expect(await dropped.moved()).toEqual([held, released]);
    });

    it("stay with the booking when their owner leaves the programme", async () => {
      const { app, page, moved, customerId } = await open();
      await leave(app.services, customerId);
      expect((await app.ok("POST", `${page}/complete`)).status).toBe("confirmed");
      expect(await moved()).toEqual([held, taken]);
    });
  });

  /** Booked, with a hotel that gives this much of its price back. */
  const booked = async (refund: number | null, { points = 2327, given = 5000 } = {}) => {
    const member = await open(points, { points: given });
    const { app, checkout, page } = member;
    await app.ok("POST", `${page}/complete`);
    const { reference } = (await database.db.one<{ reference: string }>(
      "select provider_booking_reference as reference from booking.component_bookings where id = $1", [checkout.componentId]))!;
    const { data } = await (await app.supplier.fetch(`https://api.test/v3.0/bookings/${reference}`, { method: "GET" })).json() as { data: object };
    const say = (change: object) => app.supplier.reply(`GET /v3.0/bookings/${reference}`, { data: { ...data, ...change } });
    if (refund !== null) {
      say({ cancellationPolicies: { refundableTag: "RFN", cancelPolicyInfos: refund === nuitee.price ? [] : [{ cancelTime: "2026-12-01 00:00:00", amount: Math.round((nuitee.price - refund) * 100) / 100 }] } });
    }
    app.supplier.answer(`PUT /v3.0/bookings/${reference}`, async () => {
      nuitee.cancelled(reference, refund === nuitee.price);
      return Response.json({ data: { ...data, status: "CANCELLED" } });
    });
    const path = `/checkouts/${checkout.id}/components/${checkout.componentId}`;
    return {
      ...member, say, reference, quote: () => app.ok("GET", `${path}/cancellation-quote`),
      cancel: (acceptedRefundAmount: number | null) => app.send("POST", `${path}/cancellation`, { acceptedRefundAmount }),
      /** What the supplier says when its booking is looked at again. */
      check: async () => {
        await enqueueCheck(database.db, { id: checkout.componentId, product: "Hotel" }, "Test", "test", app.services.now());
        await checkBookings(app.services);
      },
      paid: (amount: number) => payRefund(app.services, checkout.id, checkout.componentId, amount, "staff-1"),
    };
  };

  describe("cancelling", () => {
    beforeEach(() => { nuitee.price = 478.52; });
    it.each([
      // Everything, half, less than a thousandth of a point, and nothing.
      [478.52, 455.25, 0, 2327], [239.26, 227.62, 227.63, 1163.5], [0.01, 0, 455.25, 0.048], [300, 285.41, 169.84, 1458.873], [0, 0, 455.25, 0],
    ])("shares a refund of %s: %s to the card and the rest in points", async (supplier, refundAmount, cancellationFee, pointsReturned) => {
      const { app, checkout, quote, cancel, moved, balance, redemptions } = await booked(supplier);
      expect(await quote()).toEqual({ canCancel: true, isEstimate: false, refundAmount, cancellationFee, currency: "AUD", reasonCode: null, isAirlineChange: false, serviceFee: null, pointsReturned });
      const together = refundAmount + pointsReturned / 100;
      expect(together).toBeLessThanOrEqual(supplier + 1e-9);
      if (supplier !== refundAmount) expect(codeOf(await cancel(supplier))).toEqual([409, "cancellation_quote_changed"]);
      const cancelled = await cancel(refundAmount);
      expect(cancelled.status).toBe(200);
      expect(cancelled.body).toMatchObject({
        status: "Cancelled", components: [{ refund: refundAmount === 0 ? null : { amount: refundAmount, fee: cancellationFee }, points: { used: 2327, value: 23.27, returned: pointsReturned, isReturning: false } }],
      });
      const back = pointsReturned === 0 ? [] : [["Returned", pointsReturned, 0]];
      expect(await moved()).toEqual([["Reserved", -2327, 2327], ["Redeemed", 0, -2327], ...back]);
      expect((await balance()).available).toBeCloseTo(2673 + pointsReturned, 3);
      // Older apps know no `Returned`.
      const seen = (await app.ok("GET", "/me/rewards/activity")).items.map(({ kind, exactPoints, isFromCancelledBooking }: any) => [kind, exactPoints, isFromCancelledBooking]);
      expect(seen.slice(0, -1)).toEqual([...(pointsReturned === 0 ? [] : [["Released", pointsReturned, true]]), ["Redeemed", 0, false], ["Reserved", -2327, false]]);
      expect(nuitee.vouchers.at(-1)).toMatchObject({ status: pointsReturned === 0 ? "active" : "inactive" });
      expect((await redemptions()).at(-1)).toMatchObject({ status: pointsReturned === 0 ? "Taken" : "Returned" });
      // Once, whatever comes later.
      await cancel(refundAmount);
      if (refundAmount > 0) expect(await app.ok("GET", `/checkouts/${checkout.id}`)).toMatchObject({ status: "Cancelled" });
      await sweepRedemptions(app.services);
      expect(await moved()).toHaveLength(2 + back.length);
    });

    it("gives points back once the refund that nobody knew is settled, in the share that staff record", async () => {
      const { app, checkout, say, check, paid, moved } = await booked(null);
      // The hotel's own cancellation: nobody knows what comes back.
      say({ status: "CANCELLED" });
      await check();
      expect(await app.get(checkout)).toMatchObject({ components: [{ status: "Cancelled", refund: { amount: null }, points: { returned: 0, isReturning: false } }] });
      await sweepRedemptions(app.services);
      expect(await moved()).toHaveLength(2);
      expect(nuitee.vouchers.at(-1)).toMatchObject({ status: "active" });
      expect(await paid(100)).toBeNull();
      expect((await app.get(checkout)).components[0].points).toMatchObject({ returned: 0, isReturning: true });
      await sweepRedemptions(app.services);
      // 2327 x 100 / 455.25.
      expect((await moved()).slice(2)).toEqual([["Returned", 511.147, 0]]);
      expect(await paid(100)).toBe("refund_already_paid");
      expect(nuitee.vouchers.at(-1)).toMatchObject({ status: "inactive" });
    });

    it("gives no points back when staff record that nothing was refunded", async () => {
      const { app, say, check, paid, moved, checkout } = await booked(null);
      say({ status: "CANCELLED" });
      await check();
      expect(await paid(0)).toBeNull();
      await sweepRedemptions(app.services);
      expect(await moved()).toHaveLength(2);
      expect((await app.get(checkout)).components[0]).toMatchObject({ refund: null, points: { returned: 0, isReturning: false } });
      expect(await paid(100)).toBe("refund_already_paid");
      expect(await database.db.query("select 1 from booking.notification_outbox where template = 'refund-paid-v1'")).toEqual([]);
    });

    it("switches off a voucher that works again after a full refund, also long after its last day", async () => {
      const { app, cancel, moved } = await booked(478.52);
      app.advance(20 * 24 * 60);
      await cancel(455.25);
      expect(nuitee.vouchers[0]).toMatchObject({ status: "inactive", uses: 0, endsOn: "2026-12-30" });
      expect((await moved()).at(-1)).toEqual(["Returned", 2327, 0]);
    });

    it("gives all points back when staff record the whole refund", async () => {
      const { app, say, check, paid, moved, balance } = await booked(null);
      say({ status: "CANCELLED" });
      await check();
      await paid(455.25);
      await sweepRedemptions(app.services);
      expect((await moved()).slice(2)).toEqual([["Returned", 2327, 0]]);
      expect(await balance()).toEqual({ available: 5000, pending: 0, reserved: 0 });
    });

    it("follows a cancellation that Nuitée finishes later", async () => {
      const { app, checkout, cancel, say, check, moved, reference } = await booked(239.26);
      app.supplier.reply(`PUT /v3.0/bookings/${reference}`, { data: { bookingId: reference, status: "CANCELLATION_REQUESTED" } });
      expect((await cancel(227.62)).status).toBe(202);
      await sweepRedemptions(app.services);
      expect(await moved()).toHaveLength(2);
      say({ status: "CANCELLED" });
      await check();
      await sweepRedemptions(app.services);
      expect((await moved()).slice(2)).toEqual([["Returned", 1163.5, 0]]);
      expect(await app.get(checkout)).toMatchObject({ components: [{ refund: { amount: 227.62 } }] });
    });

    it("keeps the points until the voucher is off, after a full refund too", async () => {
      const { app, cancel, moved } = await booked(478.52);
      nuitee.isDown = true;
      expect((await cancel(455.25)).body.components[0].points).toMatchObject({ returned: 0, isReturning: true });
      app.advance(2);
      await sweepRedemptions(app.services);
      expect(await moved()).toHaveLength(2);
      nuitee.isDown = false;
      app.advance(2);
      await Promise.all([1, 2, 3].map(() => sweepRedemptions(app.services)));
      app.advance(2);
      await Promise.all([1, 2, 3].map(() => sweepRedemptions(app.services)));
      expect((await moved()).slice(2)).toEqual([["Returned", 2327, 0]]);
    });

    it.each(["CANCELLED", "FAILED"])("gives back the points of a booking that is %s before it was ever confirmed", async (status) => {
      const { app, checkout, page, moved } = await open(2000);
      app.supplier.answer(bookHotel, async () => {
        const { data } = await nuitee.book(app.supplier).json() as { data: { bookingId: string } };
        app.supplier.reply(`GET /v3.0/bookings/${data.bookingId}`, { data: { ...data, status } });
        return Response.json({ data: { ...data, status: "SOMETHING" } });
      });
      await app.ok("POST", `${page}/complete`);
      expect(await moved()).toEqual([held]);
      app.advance(1);
      await checkBookings(app.services);
      await sweepRedemptions(app.services);
      expect((await app.get(checkout)).components[0]).toMatchObject({ status: "RefundRequired", refund: { amount: 458.52 }, points: { returned: 2000 } });
      expect(await moved()).toEqual([held, released]);
    });

    it.each([["half of them", 229.26, 1000], ["none", 0, 0]])("keeps the points of a booking that was cancelled with charges before it was ever confirmed, until its refund gives back %s", async (_, refund, back) => {
      const { app, checkout, page, moved } = await open(2000);
      app.supplier.answer(bookHotel, async () => {
        const { data } = await nuitee.book(app.supplier).json() as { data: { bookingId: string } };
        app.supplier.reply(`GET /v3.0/bookings/${data.bookingId}`, { data: { ...data, status: "CANCELLED_WITH_CHARGES" } });
        return Response.json({ data: { ...data, status: "SOMETHING" } });
      });
      await app.ok("POST", `${page}/complete`);
      app.advance(1);
      await checkBookings(app.services);
      await sweepRedemptions(app.services);
      expect((await app.get(checkout)).components[0]).toMatchObject({ status: "Cancelled", refund: { amount: null }, points: { returned: 0, isReturning: false } });
      const waiting = await moved();
      expect(await payRefund(app.services, checkout.id, checkout.componentId, refund, "staff-1")).toBeNull();
      await sweepRedemptions(app.services);
      expect((await app.get(checkout)).components[0].points).toMatchObject({ returned: back });
      expect((await moved()).length - waiting.length).toBe(back ? 1 : 0);
      expect(await database.db.query("select template, payload_json::json as payload from booking.notification_outbox where template in ('refund-paid-v1', 'refund-none-v1')"))
        .toEqual([back ? { template: "refund-paid-v1", payload: { amount: refund, currency: "AUD" } } : { template: "refund-none-v1", payload: { arePointsKept: true } }]);
    });

    it("tells staff when a booking stands although its points went back", async () => {
      const { cancel, checkout, moved, quote } = await booked(478.52);
      await cancel(455.25);
      const again = (await loadCheckout(database.db, checkout.id))!;
      again.components[0]!.status = "Confirmed";
      await saveCheckout(database.db, again);
      expect(await database.db.query("select category, reason from booking.operational_cases where category = 'Points'")).toEqual([{ category: "Points", reason: "booked_after_points_went_back" }]);
      // They cannot come back once more.
      expect(await quote()).toMatchObject({ canCancel: true, refundAmount: 455.25, pointsReturned: 0 });
      expect(await moved()).toHaveLength(3);
    });
  });

  describe("closing the account and leaving", () => {
    const close = ({ app }: { app: Member["app"] }, pointsLost?: number) => app.customer.send("POST", "/me/close", { pointsLost });
    beforeEach(() => { nuitee.price = 478.52; });

    it("is refused while points are held, and loses nothing", async () => {
      const member = await open();
      expect(codeOf(await close(member, 3000))).toEqual([409, "points_in_use"]);
      expect(await member.balance()).toEqual({ available: 3000, pending: 0, reserved: 2000 });
      await member.app.ok("POST", `${member.page}/complete`);
      expect((await close(member, 3000)).status).toBe(204);
      expect(await member.balance()).toEqual({ available: 0, pending: 0, reserved: 0 });
    });

    it("warns of points on their way back, and they stay lost", async () => {
      const member = await booked(239.26);
      nuitee.isDown = true;
      await member.cancel(227.62);
      expect(await close(member, 2673)).toMatchObject({ status: 409, body: { code: "points_would_be_lost", points: 3836, value: 38.36 } });
      expect((await close(member, 3836)).status).toBe(204);
      nuitee.isDown = false;
      await sweepRedemptions(member.app.services);
      expect(await member.moved()).toHaveLength(2);
      expect((await member.redemptions()).at(-1)).toMatchObject({ status: "Returned", points_back: 0 });
      expect(await member.balance()).toEqual({ available: 0, pending: 0, reserved: 0 });
      expect(nuitee.vouchers.at(-1)).toMatchObject({ status: "inactive" });
    });

    it("gives nothing back for a booking that is cancelled after the account was closed", async () => {
      const member = await booked(null);
      expect((await close(member, 2673)).status).toBe(204);
      member.say({ status: "CANCELLED" });
      await member.check();
      expect(await member.paid(455.25)).toBeNull();
      await sweepRedemptions(member.app.services);
      expect(await member.moved()).toHaveLength(2);
      expect(await member.balance()).toEqual({ available: 0, pending: 0, reserved: 0 });
      expect(nuitee.vouchers.at(-1)).toMatchObject({ status: "inactive" });
    });

    it("forfeits held points of an account that older code closed", async () => {
      const member = await open();
      await database.db.transaction(async (tx) => {
        await tx.run("select 1 from rewards.members where customer_id = $1 for update", [member.customerId]);
        await tx.run("update consumer.customers set status = 'Closed', closed_at = now() where id = $1", [member.customerId]);
      });
      member.app.supplier.paymentStatus = "requires_payment_method";
      await member.app.ok("POST", `${member.page}/cancel`);
      expect(await member.moved()).toEqual([held, released]);
      expect(await member.balance()).toEqual({ available: 3000, pending: 0, reserved: 0 });
    });

    it("shows what the last attempt used, not one that was given back in the same moment", async () => {
      const { app, checkout, pay, redemptions } = await ready();
      app.supplier.fail(prebook);
      await pay();
      app.supplier.answer(prebook, async () => nuitee.hold(app.supplier));
      await pay();
      expect((await redemptions()).map(({ status }) => status).sort()).toEqual(["Held", "Returned"]);
      expect((await app.get(checkout)).components[0].points).toEqual({ used: 2000, value: 20, returned: 0, isReturning: false });
    });

    it("lets somebody who left get points of a cancelled booking back", async () => {
      const member = await booked(478.52);
      await leave(member.app.services, member.customerId);
      await member.cancel(455.25);
      expect(await member.balance()).toEqual({ available: 5000, pending: 0, reserved: 0 });
    });
  });

  describe("at the same moment", () => {
    /** Runs the first, and the second only once the first holds its own locks and the second waits for them, and then lets the first go on. */
    const inOrder = async <A, B>(first: (tx: Db) => Promise<A>, second: () => Promise<B>): Promise<[A, B]> => {
      let later: Promise<B>;
      const earlier = await database.db.transaction(async (tx) => {
        const result = await first(tx);
        later = second();
        await vi.waitFor(async () => expect((await lockWaits(database.db)).length).toBeGreaterThan(0), { timeout: 1500, interval: 10 });
        return result;
      });
      return [earlier, await later!];
    };
    const holdNow = async (member: Member, db: Db = database.db) =>
      holdPoints({ ...member.app.services, db }, (await loadCheckout(database.db, member.checkout.id))!);
    const correct = (member: Member, points: number, db: Db = database.db) =>
      adjust({ db, now: member.app.services.now }, "staff-9", { customerId: member.customerId, points, reason: "Correction", componentBookingId: null }, randomUUID());

    it("holds only what a correction by staff has left, and lets staff take only what is left", async () => {
      const one = await ready(3000);
      const [corrected, afterwards] = await inOrder((tx) => correct(one, -3000, tx), () => holdNow(one));
      expect([corrected, afterwards]).toMatchObject([{ ok: true }, { outcome: "Changed" }]);
      const other = await ready(3000);
      const [hold, refused] = await inOrder((tx) => holdNow(other, tx), () => correct(other, -3000));
      expect([hold, refused]).toMatchObject([{ outcome: "Held" }, { ok: false, code: "rewards_balance_too_low" }]);
    });

    it("never gives the same points to a payout and a booking, in either order", async () => {
      await database.db.run(`insert into rewards.payout_channels (request_id, channel, minimum_points, fee, reason, created_by, created_at)
        values (gen_random_uuid(), 'PayPal', 100, 0, 'Launch', 'staff-1', '2026-12-01')`);
      for (const isPayoutFirst of [true, false]) {
        const member = await ready(3000);
        const { services } = member.app;
        const details = { customerId: member.customerId, channel: "PayPal" as const, points: 3000, recipient: { name: "Marlowe", account: "m@example.net" }, termsVersion: 1 };
        let code = "";
        const all = { ...services, payoutsEnabled: true, allow: async () => true, sendPayoutCode: async (_: string, sent: string) => { code = sent; return { sent: true } as const; } };
        expect(await sendCode(all as never, { id: member.customerId, email: "m@example.net", preferredLocale: "en-AU" }, details)).toMatchObject({ ok: true });
        const payout = (db: Db) => requestPayout({ ...all, db }, member.customerId, { ...details, key: randomUUID() }, code);
        const results = isPayoutFirst ? await inOrder((tx) => payout(tx), () => holdNow(member))
          : await inOrder((tx) => holdNow(member, tx), () => payout(database.db));
        expect(results).toMatchObject(isPayoutFirst ? [{ ok: true }, { outcome: "Changed" }] : [{ outcome: "Held" }, { ok: false, code: "payout_points_too_many" }]);
        expect(await member.balance()).toEqual({ available: 2000, pending: 0, reserved: 3000 });
      }
    });

    it("either closes the account or holds the points, in either order", async () => {
      const closing = await ready(3000);
      const [, hold] = await inOrder((tx) => tx.run(
        "update consumer.customers set status = 'Closed', closed_at = now() where id = $1", [closing.customerId]).then(() => leave({ db: tx, now: closing.app.services.now }, closing.customerId)), () => holdNow(closing).catch((error: unknown) => error));
      expect(hold).toBeInstanceOf(StaleCheckout);
      expect(await closing.moved()).toEqual([]);
      const holding = await ready(3000);
      const [, closed] = await inOrder((tx) => holdNow(holding, tx), () => holding.app.customer.send("POST", "/me/close", { pointsLost: 5000 }));
      expect(codeOf(closed)).toEqual([409, "points_in_use"]);
    });

    it("either leaves the programme or holds the points, in either order", async () => {
      const one = await ready(3000);
      expect((await inOrder((tx) => leave({ db: tx, now: one.app.services.now }, one.customerId), () => holdNow(one)))[1]).toEqual({ outcome: "Changed" });
      const other = await ready(3000);
      await inOrder((tx) => holdNow(other, tx), () => leave(other.app.services, other.customerId));
      expect(await other.balance()).toEqual({ available: 2000, pending: 0, reserved: 3000 });
    });

    it("does not lock up when a payment ends while its points are given back", async () => {
      for (let round = 0; round < 3; round++) {
        const { app, page, moved } = await open();
        app.supplier.paymentStatus = "canceled";
        app.advance(46);
        await Promise.all([app.send("POST", `${page}/complete`), sweepCheckouts(app.services), sweepRedemptions(app.services), app.send("POST", `${page}/cancel`)]);
        await sweepRedemptions(app.services);
        app.advance(1);
        await sweepRedemptions(app.services);
        expect(await moved()).toEqual([held, released]);
      }
    });

    it("lets a slow attempt neither open a payment nor give back what a newer one holds", async () => {
      const member = await ready();
      const slow = await holdNow(member);
      const newer = await holdNow(member);
      if (slow.outcome !== "Held" || newer.outcome !== "Held") throw new Error("not held");
      expect(newer.redemption.id).toBe(slow.redemption.id);
      await giveBack(member.app.services, slow.redemption);
      expect(await member.moved()).toEqual([held]);
      await giveBack(member.app.services, newer.redemption);
      expect(await member.moved()).toEqual([held, released]);
      await expect(database.db.transaction((tx) => requireHeld(tx, slow.redemption))).rejects.toBeInstanceOf(StaleCheckout);
    });

    it("opens no payment when the points were given back while Nuitée answered", async () => {
      const { app, checkout, pay, moved, redemptions } = await ready();
      app.supplier.answer(prebook, async () => {
        const reply = nuitee.hold(app.supplier);
        await database.db.run("update rewards.redemptions set attempted_at = '2026-12-01'");
        await sweepRedemptions(app.services);
        return reply;
      });
      expect((await pay()).status).toBe(409);
      expect((await app.get(checkout)).payments).toEqual([]);
      expect(await moved()).toEqual([held, released]);
      expect(await redemptions()).toMatchObject([{ status: "Returned" }]);
    });
  });

  describe("the Worker stops", () => {
    /** Makes the database refuse one kind of write, as if the Worker had stopped just before it. */
    const stopping = async <T>(table: string, when: string, run: () => Promise<T>): Promise<T> => {
      await database.db.run("create function booking.stop() returns trigger language plpgsql as $$ begin raise exception 'stopped'; end $$");
      await database.db.run(`create trigger stop before ${when}`.replace("TABLE", table) + " execute function booking.stop()");
      try {
        return await run();
      } finally {
        await database.db.run("drop function booking.stop() cascade");
      }
    };
    const redemption = "rewards.redemptions";
    it.each([
      ["before the voucher is asked for", redemption, "update of voucher_asked_at on TABLE for each row", 0],
      ["before the voucher's ID is saved", redemption, "update of supplier_voucher_id on TABLE for each row", 1],
      ["before the payment is saved", "booking.payment_attempts", "insert on TABLE for each row", 1],
    ])("%s: the points come back, and only after the voucher is off", async (_, table, when, vouchers) => {
      const { app, pay, moved, checkout } = await ready();
      expect((await stopping(table, when, pay)).status).toBe(500);
      expect(nuitee.vouchers).toHaveLength(vouchers);
      expect((await app.get(checkout)).payments).toEqual([]);
      app.advance(16);
      await sweepRedemptions(app.services);
      expect(await moved()).toEqual([held, released]);
      expect(nuitee.vouchers.every(({ status }) => status === "inactive")).toBe(true);
      const reply = await pay();
      expect(reply.status).toBe(200);
      expect(await moved()).toEqual([held, released, held]);
      // Its own voucher, not the one that is off.
      await app.ok("POST", `${pageOf(reply)}/complete`);
      expect((await app.get(checkout)).components[0].status).toBe("Confirmed");
    });

    it("right after holding, and somebody asks again: the same points and voucher are used", async () => {
      const { app, pay, moved, checkout } = await ready();
      const hold = await holdPoints(app.services, (await loadCheckout(database.db, checkout.id))!);
      if (hold.outcome !== "Held") throw new Error("not held");
      expect(await makeVoucherFor(app.services, hold.redemption)).toBe(true);
      expect((await pay()).status).toBe(200);
      expect(await moved()).toEqual([held]);
      expect(nuitee.vouchers).toHaveLength(1);
    });

    it("right after holding, and the customer changes the points: the old ones go back first", async () => {
      const { app, pay, moved, checkout, choose, accept } = await ready();
      const hold = await holdPoints(app.services, (await loadCheckout(database.db, checkout.id))!);
      if (hold.outcome !== "Held") throw new Error("not held");
      await makeVoucherFor(app.services, hold.redemption);
      expect((await choose(2500)).status).toBe(200);
      await accept();
      expect((await pay()).status).toBe(200);
      expect(await moved()).toEqual([held, released, ["Reserved", -2500, 2500]]);
      expect(nuitee.vouchers.map(({ status }) => status)).toEqual(["inactive", "active"]);
    });

    it("after switching the voucher off: the sweep gives the points back once", async () => {
      const { app, pay, moved } = await ready();
      app.supplier.fail(prebook);
      await stopping("rewards.entries", "insert on TABLE for each row when (new.kind = 'Released')", pay);
      expect(nuitee.vouchers).toMatchObject([{ status: "inactive" }]);
      expect(await moved()).toEqual([held]);
      await sweepRedemptions(app.services);
      await sweepRedemptions(app.services);
      expect(await moved()).toEqual([held, released]);
    });

    it("leaves an attempt alone for a quarter of an hour, and a payment that is open for as long as it is", async () => {
      const [left, paying] = [await ready(), await open()];
      await holdPoints(left.app.services, (await loadCheckout(database.db, left.checkout.id))!);
      left.app.advance(14);
      await sweepRedemptions(left.app.services);
      expect(await left.moved()).toEqual([held]);
      left.app.advance(2);
      await sweepRedemptions(left.app.services);
      expect([await left.moved(), await paying.moved()]).toEqual([[held, released], [held]]);
    });

    it("keeps a checkout until its points are back, and what they did after it is deleted", async () => {
      const { app, checkout, moved } = await ready();
      const hold = await holdPoints(app.services, (await loadCheckout(database.db, checkout.id))!);
      if (hold.outcome !== "Held") throw new Error("not held");
      app.advance(31 * 24 * 60);
      const isThere = async () => (await loadCheckout(database.db, checkout.id)) !== undefined;
      const retain = () => sweepRetention({ db: database.db, now: app.services.now, files: new MemoryFiles() });
      await retain();
      expect(await isThere()).toBe(true);
      await sweepRedemptions(app.services);
      await retain();
      expect(await isThere()).toBe(false);
      expect(await moved()).toEqual([held, released]);
      expect((await app.ok("GET", "/me/rewards/activity")).items[0]).toMatchObject({ kind: "Released", points: 2000, booking: null });
    });
  });

  describe("earning, the figures and the payment page", () => {
    it.each([["LeaveOut", 714.81, 7148.1], ["Count", 734.81, 7348.1]] as const)("earns by the setting for what points paid: %s", async (paidWithPoints, counted, points) => {
      await database.db.run(`insert into rewards.earning_rules (request_id, product, percentage, starts_at, reason, created_by, created_at)
        values (gen_random_uuid(), 'Hotel', 10, '2026-12-01', 'Launch', 'staff-1', '2026-12-01')`);
      await database.db.run(`insert into rewards.earning_settings (request_id, basis, rounding, without_breakdown, paid_with_points, starts_at, reason, created_by, created_at)
        values (gen_random_uuid(), 'Gross', 'Fractions', 'Gross', $1, '2026-12-01', 'Launch', 'staff-1', '2026-12-01')`, [paidWithPoints]);
      const { app, page, checkout } = await open();
      await app.ok("POST", `${page}/complete`);
      app.advance(20);
      await awardPoints(app.services);
      expect(await database.db.one("select outcome, price, coupon, points_value, paid, counted, points from rewards.awards where component_booking_id = $1", [checkout.componentId]))
        .toEqual({ outcome: "Earned", price: 734.81, coupon: 0, points_value: 20, paid: 714.81, counted, points });
    });

    it("counts held points at the value they were used with in what is owed", async () => {
      const { app, customerId } = await open();
      await setValue(200);
      expect(await exposure(database.db, new Date("2026-12-29"))).toMatchObject({ available: 3000, reserved: 2000, reservedAud: 20 });
      expect(await reservedAudOf(database.db, customerId)).toBe(20);
      expect((await app.ok("GET", "/me/rewards")).balance).toEqual({ available: 3000, pending: 0, reserved: 2000 });
    });

    it.each([["en-AU", "Points used", "20.00"], ["de", "Eingelöste Punkte", "20,00"]])("names the points on the payment page in %s", async (locale, label, amount) => {
      const { app, checkout, page } = await open();
      await database.db.run("update booking.checkout_sessions set customer_locale = $1", [locale]);
      const { body } = await app.page(page);
      expect(body).toContain(`<span>${label}</span><bdi>−AUD ${amount}</bdi>`);
      expect(body).toContain('data-amount="714.81"');
      expect(body).not.toContain(nuitee.vouchers[0]!.code);
      expect(await app.get(checkout)).toMatchObject({ status: "PaymentPending" });
    });

    it("keeps a voucher code out of the logs when Nuitée repeats it", async () => {
      const { app, pay } = await ready();
      app.supplier.answer(prebook, async () => Response.json({ error: { code: 4001, description: `The voucher code ${nuitee.vouchers[0]!.code} is odd` } }, { status: 400 }));
      await pay();
      expect(JSON.stringify(logged)).toContain("The voucher code [voucher] is odd");
    });

    it("costs checkouts without points no lock and no query", async () => {
      const asked: string[] = [];
      const watching = (db: Db): Db => ({
        query: (sql, values) => (asked.push(sql), db.query(sql, values)), one: (sql, values) => (asked.push(sql), db.one(sql, values)),
        run: (sql, values) => (asked.push(sql), db.run(sql, values)), transaction: (work) => db.transaction((tx) => work(watching(tx))),
      });
      const app = startJourney(watching(database.db));
      nuitee.connect(app);
      await app.ok("POST", `${await app.openPayment(await app.acceptOffer(true))}/complete`);
      // Loading a checkout reads what came of its points in the same query.
      expect(asked.filter((sql) => /rewards\./.test(sql) && !/from booking\.checkout_sessions s\b/.test(sql))).toEqual([]);
    });
  });

  describe("what more than one rule guards", () => {
    const hold = async (member: Member, db: Db = database.db) => {
      const result = await holdPoints({ ...member.app.services, db }, (await loadCheckout(database.db, member.checkout.id))!);
      if (result.outcome !== "Held") throw new Error(result.outcome);
      return result.redemption;
    };
    const offerIs = (member: Member, change: string) => database.db.run(
      `update booking.checkout_revision_components set ${change} where checkout_revision_id in (select id from booking.checkout_revisions where checkout_session_id = $1)`, [member.checkout.id]);

    it("takes no points for a hotel of another supplier, nor for a hotel with anything beside it", async () => {
      const other = await start();
      await offerIs(other, "provider_binding = replace(provider_binding, 'LiteAPI', 'Duffel')");
      expect((await other.look()).reasonCode).toBe("points_not_for_this_booking");
      const member = await start();
      const checkout = (await loadCheckout(database.db, member.checkout.id))!;
      const revision = checkout.revisions.at(-1)!;
      revision.components.push({ ...revision.components[0]! });
      expect((await pointsOptions(member.app.services, checkout)).reasonCode).toBe("points_not_for_this_booking");
    });

    it("goes on with all of somebody's points, and asks Nuitée for one voucher", async () => {
      const member = await ready(2000, { points: 2000 });
      const first = await hold(member);
      expect(await makeVoucherFor(member.app.services, first)).toBe(true);
      expect((await member.look())).toMatchObject({ canUse: true, balance: 2000 });
      const second = await hold(member);
      expect(second.id).toBe(first.id);
      expect(await makeVoucherFor(member.app.services, second)).toBe(true);
      expect(member.app.supplier.count(makeVoucher)).toBe(1);
    });

    it("measures what fits by the value that was chosen, not by today's", async () => {
      const member = await ready(5000);
      await setValue(5);
      expect((await member.pay()).status).toBe(200);
      expect(await member.moved()).toEqual([["Reserved", -5000, 5000]]);
    });

    it("holds nothing for a closed account, or for a checkout that has changed", async () => {
      const closed = await ready();
      await database.db.run("update consumer.customers set status = 'Closed', closed_at = now() where id = $1", [closed.customerId]);
      await expect(hold(closed)).rejects.toBeInstanceOf(StaleCheckout);
      const member = await ready();
      const before = (await loadCheckout(database.db, member.checkout.id))!;
      member.app.advance(1);
      await member.choose(3000);
      await expect(holdPoints(member.app.services, before)).rejects.toBeInstanceOf(StaleCheckout);
      expect([await closed.moved(), await member.moved()]).toEqual([[], []]);
    });

    it("starts to give points back as soon as another number is chosen", async () => {
      const member = await ready();
      await hold(member);
      await member.choose(3000);
      expect((await member.redemptions()).map(({ status }) => status)).not.toContain("Held");
    });

    it("remembers that a voucher may exist when a later attempt to make it is refused", async () => {
      const member = await ready();
      const { app } = member;
      // Made, but neither that answer nor the list arrives.
      app.supplier.answer(makeVoucher, async () => { nuitee.make(app.supplier); throw new TypeError("connection reset"); });
      app.supplier.fail(listVouchers);
      expect(await makeVoucherFor(app.services, await hold(member))).toBe(false);
      app.supplier.answer(makeVoucher, async () => Response.json({ error: { code: 400, description: "no" } }, { status: 400 }));
      const again = await hold(member);
      expect(await makeVoucherFor(app.services, again)).toBe(false);
      await giveBack(app.services, again);
      expect(await member.moved()).toEqual([held]);
      nuitee.connect(app);
      await sweepRedemptions(app.services);
      expect(await member.moved()).toEqual([held, released]);
    });

    it("does not count a voucher as gone while the list still has it", async () => {
      const member = await ready();
      const redemption = await hold(member);
      await makeVoucherFor(member.app.services, redemption);
      member.app.supplier.answer(`PUT /vouchers/${nuitee.vouchers[0]!.id}/status`, async () => Response.json({}, { status: 404 }));
      await giveBack(member.app.services, redemption);
      expect(await member.moved()).toEqual([held]);
    });

    it("leaves the points of a new payment alone when an older return finishes late", async () => {
      const member = await ready();
      const { app } = member;
      const redemption = await hold(member);
      await makeVoucherFor(app.services, redemption);
      nuitee.beforeSwitch = async () => {
        nuitee.beforeSwitch = null;
        await sweepRedemptions(app.services);
        expect((await member.pay()).status).toBe(200);
      };
      await giveBack(app.services, redemption);
      expect(await member.moved()).toEqual([held, released, held]);
    });

    it("stops a sweep at the first voucher that cannot be switched off, and starts the next with another", async () => {
      const members = [await ready(), await ready()];
      nuitee.isDown = true;
      const asked: string[] = [];
      for (const [index, member] of members.entries()) {
        // Which began to go back first is certain.
        member.app.advance(index);
        const redemption = await hold(member);
        await makeVoucherFor(member.app.services, redemption);
        await giveBack(member.app.services, redemption);
        member.app.advance(1);
      }
      nuitee.beforeSwitch = async () => { asked.push("switch"); };
      const { app } = members[1]!;
      const tried = async () => (await database.db.query<{ id: string }>("select id from rewards.redemptions order by tried_at desc limit 1"))[0]!.id;
      const first = (app.advance(5), await sweepRedemptions(app.services), await tried());
      const calls = asked.length;
      const second = (app.advance(5), await sweepRedemptions(app.services), await tried());
      expect(second).not.toBe(first);
      expect(asked).toHaveLength(calls * 2);
      expect(await database.db.query("select 1 from rewards.redemptions where status = 'Returned'")).toEqual([]);
    });

    it("waits for staff when a refund is in another currency", async () => {
      const member = await booked(null);
      member.say({ status: "CANCELLED" });
      await member.check();
      await database.db.run("update booking.refunds set currency = 'USD'");
      await member.paid(455.25);
      await sweepRedemptions(member.app.services);
      expect(await member.moved()).toHaveLength(2);
    });

    it("keeps the account open while the points of a booking that was not made are on their way back", async () => {
      const member = await open();
      nuitee.isDown = true;
      member.app.supplier.paymentStatus = "requires_payment_method";
      await member.app.ok("POST", `${member.page}/cancel`);
      expect(await member.redemptions()).toMatchObject([{ status: "Returning" }]);
      expect(codeOf(await member.app.customer.send("POST", "/me/close", { pointsLost: 5000 }))).toEqual([409, "points_in_use"]);
    });

    it("keeps a second attempt out for as long as making a voucher and holding a room can take", async () => {
      const { app, pay } = await ready();
      let second: Awaited<ReturnType<typeof pay>> | undefined;
      app.supplier.answer(prebook, async () => {
        app.advance(4);
        second ??= await pay();
        return nuitee.hold(app.supplier);
      });
      expect((await pay("same")).status).toBe(200);
      expect(second!.status).not.toBe(200);
      expect(app.supplier.count(prebook)).toBe(1);
    });

    it("saves a checkout with points only once it has the member, so that nobody waits for each other", async () => {
      const member = await ready();
      const checkout = (await loadCheckout(database.db, member.checkout.id))!;
      let saving: Promise<unknown>;
      await database.db.transaction(async (tx) => {
        await tx.run("select 1 from rewards.members where customer_id = $1 for no key update", [member.customerId]);
        saving = saveCheckout(database.db, checkout);
        await vi.waitFor(async () => expect((await lockWaits(database.db)).length).toBeGreaterThan(0), { timeout: 1500, interval: 10 });
        await tx.run("select 1 from booking.checkout_sessions where id = $1 for no key update nowait", [checkout.id]);
      });
      await saving!;
    });
  });
});
