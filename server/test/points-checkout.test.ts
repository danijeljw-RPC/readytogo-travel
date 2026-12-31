import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sweepCheckouts } from "../src/booking/sweep.ts";
import { issueCoupon } from "../src/coupons/coupons.ts";
import { sweepRedemptions } from "../src/rewards/redemptions.ts";
import { leave } from "../src/rewards/members.ts";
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

    it.each([["another refusal", { code: 2001, description: "sold out" }], ["a voucher that is off", { code: 40033, description: "voucher no longer active" }], ["a voucher that is used up", { code: 40036, description: "voucher usage limit reached" }]])(
      "go back when Nuitée does not book because of %s", async (_, error) => {
        const { app, checkout, page, moved } = await open();
        app.supplier.reply(bookHotel, { error }, 400);
        await app.ok("POST", `${page}/complete`);
        expect(await app.get(checkout)).toMatchObject({
          status: "RequiresSupport", components: [{ status: "RefundRequired", failureCode: "supplier_declined_booking", refund: { amount: 714.81 }, points: { used: 2000, returned: 0, isReturning: true } }],
        });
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

    it("are gone for an old form that is paid late, so nothing is booked and the money is owed", async () => {
      const { app, checkout, page, moved } = await open();
      app.supplier.paymentStatus = "requires_payment_method";
      await app.ok("POST", `${page}/cancel`);
      app.supplier.paymentStatus = "succeeded";
      expect((await app.ok("POST", `${page}/complete`)).status).toBe("support");
      expect(app.supplier.count(bookHotel)).toBe(0);
      expect(await app.get(checkout)).toMatchObject({ components: [{ status: "RefundRequired", failureCode: "points_already_returned", refund: { amount: 714.81 } }] });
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
});
