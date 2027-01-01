import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { changeCase, listProblemCases, openCase } from "../src/booking/cases.ts";
import { checkBookings } from "../src/booking/checks.ts";
import { findLostOrders } from "../src/booking/lost-orders.ts";
import { settleOutcome } from "../src/booking/outcomes.ts";
import { payRefund } from "../src/booking/refunds.ts";
import { sweepCheckouts } from "../src/booking/sweep.ts";
import { enqueueCheck } from "../src/booking/store.ts";
import type { Db } from "../src/lib/db.ts";
import { sweepRedemptions } from "../src/rewards/redemptions.ts";
import { findStaffRedemption, type Settlement, settle } from "../src/rewards/settlements.ts";
import { lockWaits } from "./database.ts";
import { useDatabase } from "./harness.ts";
import { bookHotel, cancelByHotel, codeOf, emptyTables, giveUp, loseAnswer, type MemberOptions, Nuitee, type OpenMember, openWithPoints, setUpProgramme } from "./points-at-checkout.ts";

describe("settling points that nothing else can decide", () => {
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
    for (const { code, status } of await database.db.query<{ code: string; status: string }>("select voucher_code as code, status from rewards.redemptions")) {
      if (status === "Returned") expect(nuitee.find(code)?.status ?? "none").not.toBe("active");
      expect(JSON.stringify(logged)).not.toContain(code);
    }
  });

  const open = (options?: MemberOptions) => openWithPoints(database.db, nuitee, 2000, options);
  /** The booking's outcome is not known, and staff closed its case without one. */
  const unknown = async (options?: MemberOptions) => {
    return giveUp(await open(options));
  };
  /** The supplier has the booking, but does not confirm it. */
  const pending = async () => {
    const member = await open();
    member.app.supplier.answer(bookHotel, async () => {
      const { data } = await nuitee.book(member.app.supplier).json() as { data: { bookingId: string } };
      member.app.supplier.fail(`GET /v3.0/bookings/${data.bookingId}`);
      return Response.json({ data: { ...data, status: "PENDING" } });
    });
    await member.complete();
    expect((await member.app.get(member.checkout)).status).toBe("BookingPending");
    return member;
  };
  const giveUpChecks = async (member: OpenMember) => {
    // Before that, closing the case would only begin them again.
    member.app.advance((Date.parse("2027-02-20") - member.app.services.now().getTime()) / 60_000);
    for (let look = 0; look < 8; look++) {
      member.app.advance(24 * 60);
      await checkBookings(member.app.services);
    }
  };
  /** Its checks gave up, and staff closed the case about that. */
  const abandoned = async () => {
    const member = await pending();
    await giveUpChecks(member);
    await member.closeCases();
    return member;
  };
  /** Staff open a case about the booking, or the system does. */
  const problemCase = (member: OpenMember, reason = "test") => openCase(database.db, member.app.services.now(), { scope: "test", key: [member.redemptionId], componentId: member.checkout.componentId, category: "Test", reason });
  const undecided = async () => cancelByHotel(await open());
  const seenOf = async ({ redemptionId }: OpenMember) => (await findStaffRedemption(database.db, new Date(), redemptionId))!.mark;
  const send = async (member: OpenMember, pointsBack: number, change: Partial<Settlement> = {}, { by = "staff-1", requestId = randomUUID() as string } = {}) =>
    settle(member.app.services, by, { redemptionId: member.redemptionId, pointsBack, reason: "The hotel says so", mark: await seenOf(member), ...change }, requestId);
  const problem = async ({ app, redemptionId }: OpenMember) => (await findStaffRedemption(database.db, app.services.now(), redemptionId))!.problem;
  const refused = (code: string) => ({ ok: false, code });
  const settlements = () => database.db.query("select points_back, reason, created_by, created_at from rewards.redemption_settlements");
  const last = async ({ redemptions }: OpenMember) => (await redemptions()).at(-1)!;
  const close = ({ app }: OpenMember, pointsLost: number) => app.customer.send("POST", "/me/close", { pointsLost });
  const [held, taken, released] = [["Reserved", -2000, 2000], ["Redeemed", 0, -2000], ["Released", 2000, -2000]];
  const cases = async ({ checkout }: OpenMember) => (await listProblemCases(database.db, { checkoutId: checkout.id })).map(({ category, reason }) => [category, reason]);

  describe("of a booking nobody knows the outcome of", () => {
    it.each([
      [2000, [held, released], "Returned", 5000], [0, [held, taken], "Taken", 3000], [500.125, [held, taken, ["Returned", 500.125, 0]], "Returned", 3500.125],
    ] as const)("gives %s points back, and lets the account be closed", async (pointsBack, moved, status, available) => {
      const member = await unknown();
      expect(await problem(member)).toBeNull();
      expect(codeOf(await close(member, 3000))).toEqual([409, "points_in_use"]);
      expect(await send(member, pointsBack)).toEqual({ ok: true });
      expect(await member.moved()).toEqual(moved);
      expect(await last(member)).toMatchObject({ status });
      expect(await member.balance()).toEqual({ available, pending: 0, reserved: 0 });
      expect(nuitee.vouchers).toMatchObject([{ status: pointsBack === 0 ? "active" : "inactive" }]);
      expect(await settlements()).toEqual([{ points_back: pointsBack, reason: "The hotel says so", created_by: "staff-1", created_at: member.app.services.now() }]);
      member.app.advance(26 * 60);
      await sweepCheckouts(member.app.services);
      await sweepRedemptions(member.app.services);
      expect(await member.moved()).toEqual(moved);
      expect((await close(member, Math.floor(available))).status).toBe(204);
      expect(await member.balance()).toEqual({ available: 0, pending: 0, reserved: 0 });
    });

    it("is not possible while staff have its case open", async () => {
      const member = await loseAnswer(await open());
      member.app.advance(12 * 60 + 1);
      expect(await send(member, 2000)).toEqual(refused("redemption_case_open"));
      expect(await member.moved()).toEqual([held]);
      await member.closeCases();
      expect(await send(member, 2000)).toEqual({ ok: true });
    });

    it("is not possible while the booking is still looked for, also with its case closed", async () => {
      const member = await loseAnswer(await open());
      await member.closeCases();
      expect(await send(member, 2000)).toEqual(refused("redemption_under_way"));
      member.app.advance(11 * 60 + 58);
      expect(await send(member, 2000)).toEqual(refused("redemption_under_way"));
      // It turns up, and staff are told.
      const { data } = await nuitee.book(member.app.supplier).json() as { data: { bookingId: string } };
      member.app.supplier.reply("GET /v3.0/bookings", { data: [{ bookingId: data.bookingId }] });
      await findLostOrders(member.app.services);
      expect(await cases(member)).toEqual([["LostOrder", "order_found_after_case_closed"]]);
      expect(await send(member, 2000)).toEqual(refused("redemption_case_open"));
      expect(await member.moved()).toEqual([held]);
    });

    it("is not possible until the case about points held for long is closed, which does not open again", async () => {
      const member = await unknown();
      member.app.advance(24 * 60);
      await sweepRedemptions(member.app.services);
      expect(await cases(member)).toEqual([["Points", "points_held_for_long"]]);
      expect(await send(member, 0)).toEqual(refused("redemption_case_open"));
      await member.closeCases();
      await sweepRedemptions(member.app.services);
      expect(await cases(member)).toEqual([]);
      expect(await send(member, 0)).toEqual({ ok: true });
    });

    it("comes at last when the supplier says pending for good", async () => {
      const member = await open();
      member.app.supplier.answer(bookHotel, async () => {
        const { data } = await nuitee.book(member.app.supplier).json() as { data: { bookingId: string } };
        member.app.supplier.reply(`GET /v3.0/bookings/${data.bookingId}`, { data: { ...data, status: "PENDING" } });
        return Response.json({ data: { ...data, status: "PENDING" } });
      });
      await member.complete();
      await checkBookings(member.app.services);
      expect(await send(member, 0)).toEqual(refused("redemption_under_way"));
      member.app.advance((Date.parse("2027-02-20") - member.app.services.now().getTime()) / 60_000);
      await checkBookings(member.app.services);
      expect(await cases(member)).toEqual([["Reconciliation", "booking_never_confirmed"]]);
      expect(await send(member, 0)).toEqual(refused("redemption_case_open"));
      await member.closeCases();
      expect(codeOf(await close(member, 3000))).toEqual([409, "points_in_use"]);
      expect(await send(member, 0)).toEqual({ ok: true });
      expect((await close(member, 3000)).status).toBe(204);
    });

    it("is not possible while the payment is open", async () => {
      const member = await open();
      expect(await send(member, 0)).toEqual(refused("redemption_under_way"));
      expect(await member.moved()).toEqual([held]);
    });

    it("is not possible while its supplier is still being asked, nor with the case that ends in", async () => {
      const member = await pending();
      expect(await send(member, 0)).toEqual(refused("redemption_under_way"));
      await giveUpChecks(member);
      expect(await send(member, 0)).toEqual(refused("redemption_case_open"));
      await member.closeCases();
      expect(await send(member, 0)).toEqual({ ok: true });
    });

    it("is not possible when its checks gave up early, as closing the case begins them again", async () => {
      const member = await pending();
      for (let look = 0; look < 8; look++) {
        member.app.advance(60);
        await checkBookings(member.app.services);
      }
      expect(await cases(member)).toEqual([["Reconciliation", "supplier_retrieval_retry_exhausted"]]);
      await member.closeCases();
      expect(await send(member, 0)).toEqual(refused("redemption_under_way"));
    });

    it.each([[2000, "Returned"], [0, "Taken"]])("leaves the points as settled when staff record the outcome later, with %s of them back", async (pointsBack, status) => {
      for (const reference of [null, "booked"]) {
        const member = await abandoned();
        await send(member, pointsBack);
        await sweepRedemptions(member.app.services);
        const moved = await member.moved();
        const { checkout, app } = member;
        expect(await settleOutcome(app.services, "staff-1", checkout.id, checkout.componentId, { reference, note: "By phone" })).toBeNull();
        await sweepRedemptions(app.services);
        expect([await member.moved(), (await last(member)).status]).toEqual([moved, status]);
        const looked = (await cases(member)).filter(([category]) => category === "Points").map(([, reason]) => reason);
        expect(looked).toEqual(reference === null ? [pointsBack === 0 ? "stopped_after_points_were_settled" : "refund_after_points_were_settled"] : pointsBack === 0 ? [] : ["booked_after_points_went_back"]);
      }
    });

    it("is not possible again once something has its supplier asked", async () => {
      const member = await abandoned();
      expect(await problem(member)).toBeNull();
      await enqueueCheck(database.db, { id: member.checkout.componentId, product: "Hotel" }, "Webhook", "test", member.app.services.now());
      expect(await send(member, 0)).toEqual(refused("redemption_under_way"));
    });

    it("tells staff when the booking stands after all, and leaves what they decided", async () => {
      for (const pointsBack of [2000, 0]) {
        const member = await abandoned();
        expect(await send(member, pointsBack)).toEqual({ ok: true });
        const moved = await member.moved();
        await member.check({ status: "CONFIRMED" });
        await sweepRedemptions(member.app.services);
        expect((await member.app.get(member.checkout)).components[0].status).toBe("Confirmed");
        expect([await member.moved(), await cases(member)]).toEqual([moved, pointsBack === 0 ? [] : [["Points", "booked_after_points_went_back"]]]);
        // And when it is cancelled later.
        await member.check({ status: "CANCELLED" });
        await payRefund(member.app.services, member.checkout.id, member.checkout.componentId, 714.81, "staff-1");
        await sweepRedemptions(member.app.services);
        expect(await member.moved()).toEqual(moved);
        expect(await cases(member)).toContainEqual(["Points", "refund_after_points_were_settled"]);
        if (pointsBack === 0) expect(await cases(member)).toContainEqual(["Points", "stopped_after_points_were_settled"]);
      }
    });
  });

  describe("of a cancelled booking whose refund nobody knows", () => {
    it.each([[0, 3000], [750, 3750], [2000, 5000]])("gives %s points back once, whatever is recorded later", async (pointsBack, available) => {
      const member = await undecided();
      expect(await problem(member)).toBeNull();
      expect(await send(member, pointsBack)).toEqual({ ok: true });
      const moved = [held, taken, ...(pointsBack === 0 ? [] : [["Returned", pointsBack, 0]])];
      expect(await member.moved()).toEqual(moved);
      expect(await payRefund(member.app.services, member.checkout.id, member.checkout.componentId, 714.81, "staff-1")).toBeNull();
      await sweepRedemptions(member.app.services);
      expect(await member.moved()).toEqual(moved);
      expect((await member.balance()).available).toBe(available);
      // Staff may want to compare the two, once.
      expect(await cases(member)).toEqual([["Points", "refund_after_points_were_settled"]]);
      await member.closeCases();
      await member.check({ status: "CANCELLED", hotelConfirmationCode: "other" });
      expect(await cases(member)).not.toContainEqual(["Points", "refund_after_points_were_settled"]);
    });

    it("is not possible while staff have a case of it open", async () => {
      const member = await undecided();
      await problemCase(member);
      expect(await send(member, 0)).toEqual(refused("redemption_case_open"));
      await member.closeCases();
      expect(await send(member, 0)).toEqual({ ok: true });
    });

    it("is not possible for a booking that stands, or whose refund is known", async () => {
      const member = await open();
      await member.complete();
      expect(await send(member, 0)).toEqual(refused("redemption_decided"));
      await member.check({ status: "CANCELLED" });
      nuitee.isDown = true;
      expect(await payRefund(member.app.services, member.checkout.id, member.checkout.componentId, 100, "staff-1")).toBeNull();
      expect(await send(member, 2000)).toEqual(refused("redemption_decided"));
      nuitee.isDown = false;
      await sweepRedemptions(member.app.services);
      expect(await send(member, 2000)).toEqual(refused("redemption_decided"));
      // Nothing to pay is known too.
      const other = await undecided();
      await database.db.run("update booking.refunds set amount = 0 where component_booking_id = $1", [other.checkout.componentId]);
      expect(await send(other, 2000)).toEqual(refused("redemption_decided"));
      await database.db.run("update booking.refunds set amount = null, paid_amount = 5, paid_by = 'staff-1', paid_at = now() where component_booking_id = $1", [other.checkout.componentId]);
      expect(await send(other, 2000)).toEqual(refused("redemption_decided"));
    });

    it("is possible when the refund is in another currency", async () => {
      const member = await undecided();
      await database.db.run("update booking.refunds set amount = 5, currency = 'USD' where component_booking_id = $1", [member.checkout.componentId]);
      expect(await send(member, 10)).toEqual({ ok: true });
    });
  });

  it("switches the voucher off first, and the sweep goes on until it is", async () => {
    const member = await undecided();
    nuitee.isDown = true;
    expect(await send(member, 750)).toEqual({ ok: true });
    expect(await member.moved()).toEqual([held, taken]);
    expect(await last(member)).toMatchObject({ status: "Returning", points_back: 750 });
    nuitee.isDown = false;
    member.app.advance(1);
    await Promise.all([1, 2, 3].map(() => sweepRedemptions(member.app.services)));
    expect(await member.moved()).toEqual([held, taken, ["Returned", 750, 0]]);
    expect(nuitee.vouchers).toMatchObject([{ status: "inactive" }]);
  });

  describe("is refused", () => {
    it.each([-1, 2000.001, 0.0001, Number.NaN, Infinity])("for %s points", async (pointsBack) => {
      const member = await undecided();
      expect(await send(member, pointsBack)).toEqual(refused("redemption_points_invalid"));
      expect(await settlements()).toEqual([]);
    });
    it("without a reason, for one's own points, or without an ID", async () => {
      const member = await undecided();
      expect(await send(member, 1, { reason: " " })).toEqual(refused("rewards_reason_required"));
      expect(await send(member, 1, { reason: "x".repeat(501) })).toEqual(refused("rewards_reason_too_long"));
      expect(await send(member, 1, {}, { by: member.app.subject })).toEqual(refused("rewards_own_points"));
      expect(await send(member, 1, {}, { requestId: "x" })).toEqual(refused("rewards_request_invalid"));
      expect(await send(member, 1, { redemptionId: randomUUID() })).toEqual(refused("redemption_not_found"));
      expect(await settlements()).toEqual([]);
    });
    it("when what was seen has changed since", async () => {
      const member = await abandoned();
      const mark = await seenOf(member);
      expect(await problem(member)).toBeNull();
      await member.check({ status: "CONFIRMED" });
      await member.check({ status: "CANCELLED" });
      await member.closeCases();
      expect(await problem(member)).toBeNull();
      expect(await send(member, 2000, { mark })).toEqual(refused("redemption_changed"));
      expect(await send(member, 2000)).toEqual({ ok: true });
    });
    it("when a case was opened and closed since, or the refund has another amount", async () => {
      const member = await undecided();
      const first = await seenOf(member);
      member.app.advance(1);
      const id = await problemCase(member);
      await changeCase(database.db, member.app.services.now(), id!, "staff-2", { action: "resolve", note: "Asked" });
      expect(await send(member, 1, { mark: first })).toEqual(refused("redemption_changed"));
      await database.db.run("update booking.refunds set amount = 5, currency = 'USD' where component_booking_id = $1", [member.checkout.componentId]);
      const second = await seenOf(member);
      await database.db.run("update booking.refunds set amount = 6 where component_booking_id = $1", [member.checkout.componentId]);
      expect(await send(member, 1, { mark: second })).toEqual(refused("redemption_changed"));
      expect(await send(member, 1)).toEqual({ ok: true });
    });
    it("for a closed account, unless none come back", async () => {
      const member = await undecided();
      expect((await close(member, 3000)).status).toBe(204);
      expect(await send(member, 1)).toEqual(refused("rewards_account_closed"));
      expect(await send(member, 0)).toEqual({ ok: true });
    });
  });

  describe("happens once", () => {
    it("however often it is sent, and not with other values", async () => {
      const member = await undecided();
      const [mark, requestId] = [await seenOf(member), randomUUID()];
      const again = (pointsBack = 750, reason = "The hotel says so", by = "staff-1") => settle(member.app.services, by, { redemptionId: member.redemptionId, pointsBack, reason, mark }, requestId);
      expect(await Promise.all([again(), again(), again()])).toEqual(Array(3).fill({ ok: true }));
      expect(await again(750, " The hotel says so ")).toEqual({ ok: true });
      for (const answer of [await again(751), await again(750, "Other"), await again(750, "The hotel says so", "staff-2")]) expect(answer).toEqual(refused("rewards_request_reused"));
      expect(await settlements()).toHaveLength(1);
      expect(await member.moved()).toHaveLength(3);
      const other = await undecided();
      expect(await send(other, 750, {}, { requestId })).toEqual(refused("rewards_request_reused"));
      expect(await other.moved()).toHaveLength(2);
    });

    it("when one form comes for the points of two customers at the same moment", async () => {
      const [one, other] = [await undecided(), await undecided()];
      const requestId = randomUUID();
      const marks = [await seenOf(one), await seenOf(other)] as const;
      let running: Promise<unknown>[] = [];
      await database.db.transaction(async (tx: Db) => {
        await tx.run("lock table rewards.redemption_settlements in exclusive mode");
        running = [send(one, 5, { mark: marks[0] }, { requestId }), send(other, 5, { mark: marks[1] }, { requestId })];
        await vi.waitFor(async () => expect(await lockWaits(tx)).toHaveLength(2), { timeout: 10_000 });
      });
      const answers = await Promise.all(running);
      expect(answers).toContainEqual({ ok: true });
      expect(answers).toContainEqual(refused("rewards_request_reused"));
      expect(await settlements()).toHaveLength(1);
      expect([...await one.moved(), ...await other.moved()]).toHaveLength(5);
    });

    it("when two members of staff do it at the same moment", async () => {
      const member = await undecided();
      const mark = await seenOf(member);
      const answers = await Promise.all([send(member, 100, { mark }), send(member, 0, { mark }, { by: "staff-2" })]);
      expect(answers).toContainEqual({ ok: true });
      expect(answers).toContainEqual(refused("redemption_settled"));
      const [kept] = await settlements() as { points_back: number }[];
      expect((await member.moved()).slice(2)).toEqual(kept!.points_back === 0 ? [] : [["Returned", 100, 0]]);
    });
  });

  /** Lets these wait for the member in this order, and then go on. */
  const inTurn = async <T extends (() => Promise<unknown>)[]>({ customerId }: OpenMember, ...steps: T) => {
    let running: Promise<unknown>[] = [];
    await database.db.transaction(async (tx: Db) => {
      await tx.run("select 1 from rewards.members where customer_id = $1 for update", [customerId]);
      for (const [index, step] of steps.entries()) {
        running.push(step());
        await vi.waitFor(async () => expect(await lockWaits(tx)).toHaveLength(index + 1), { timeout: 10_000 });
      }
    });
    return Promise.all(running);
  };

  describe("at the same moment as", () => {
    const refund = ({ app, checkout }: OpenMember) => () => payRefund(app.services, checkout.id, checkout.componentId, 714.81, "staff-2");

    it("a refund that is recorded first: the points follow the refund", async () => {
      const member = await undecided();
      const mark = await seenOf(member);
      expect(await inTurn(member, refund(member), () => send(member, 0, { mark }))).toEqual([null, refused("redemption_decided")]);
      await sweepRedemptions(member.app.services);
      expect((await member.moved()).slice(2)).toEqual([["Returned", 2000, 0]]);
      expect(await settlements()).toEqual([]);
    });
    it("a refund that is recorded second: the points stay as settled", async () => {
      const member = await undecided();
      const mark = await seenOf(member);
      expect(await inTurn(member, () => send(member, 0, { mark }), refund(member))).toEqual([{ ok: true }, null]);
      await sweepRedemptions(member.app.services);
      expect(await member.moved()).toEqual([held, taken]);
      expect(await member.app.get(member.checkout)).toMatchObject({ components: [{ refund: { paidAmount: 714.81 } }] });
    });
    it("a late payment: it is booked with its points, and nothing is settled", async () => {
      const member = await open();
      const mark = await seenOf(member);
      const [answer] = await inTurn(member, () => send(member, 2000, { mark }), member.complete);
      expect(answer).toEqual(refused("redemption_under_way"));
      expect(await member.moved()).toEqual([held, taken]);
      expect((await member.app.get(member.checkout)).components[0].status).toBe("Confirmed");
      expect(nuitee.vouchers).toMatchObject([{ status: "active", uses: 1 }]);
    });
    it("the sweep: what comes back comes back once", async () => {
      const member = await unknown();
      const mark = await seenOf(member);
      await Promise.all([sweepRedemptions(member.app.services), send(member, 500, { mark }), sweepRedemptions(member.app.services), sweepCheckouts(member.app.services)]);
      await Promise.all([1, 2].map(() => sweepRedemptions(member.app.services)));
      expect(await member.moved()).toEqual([held, taken, ["Returned", 500, 0]]);
    });
  });

  it("leaves the customer no promise of points that will not come", async () => {
    for (const pointsBack of [2000, 0]) {
      const member = await abandoned();
      expect(await send(member, pointsBack)).toEqual({ ok: true });
      // All of the money would come back, so that all points would too.
      await member.check({ status: "CONFIRMED", cancellationPolicies: { refundableTag: "RFN", cancelPolicyInfos: [] } });
      const { reference } = (await database.db.one<{ reference: string }>("select provider_booking_reference as reference from booking.component_bookings where id = $1", [member.checkout.componentId]))!;
      member.app.supplier.answer(`PUT /v3.0/bookings/${reference}`, async () => Response.json({ data: { status: "CANCELLED" } }));
      const quote = await member.app.ok("GET", `/checkouts/${member.checkout.id}/components/${member.checkout.componentId}/cancellation-quote`);
      expect(quote).toMatchObject({ canCancel: true, refundAmount: 714.81, pointsReturned: 0 });
      const moved = await member.moved();
      expect((await member.app.send("POST", `/checkouts/${member.checkout.id}/components/${member.checkout.componentId}/cancellation`, { acceptedRefundAmount: quote.refundAmount })).status).toBeLessThan(300);
      expect(await member.moved()).toEqual(moved);
    }
  });

  describe("in the database", () => {
    const insert = (id: string, points: number, reason = "Test") => database.db.run(
      "insert into rewards.redemption_settlements (redemption_id, request_id, points_back, reason, created_by, created_at) values ($1, gen_random_uuid(), $2, $3, 'staff-1', now())", [id, points, reason]);
    it("agrees with its redemption, and never changes", async () => {
      const [member, standing] = [await undecided(), await open()];
      await expect(insert(member.redemptionId, 5)).rejects.toThrow("a settlement is not what became of its points");
      await expect(insert(standing.redemptionId, 0)).rejects.toThrow("a settlement is not what became of its points");
      const returning = await undecided();
      nuitee.isDown = true;
      await payRefund(returning.app.services, returning.checkout.id, returning.checkout.componentId, 100, "staff-1");
      expect(await last(returning)).toMatchObject({ status: "Returning" });
      await expect(insert(returning.redemptionId, 5)).rejects.toThrow("a settlement is not what became of its points");
      nuitee.isDown = false;
      await expect(insert(member.redemptionId, 0, " ")).rejects.toThrow("written_text");
      expect(await send(member, 750)).toEqual({ ok: true });
      await expect(insert(member.redemptionId, 750)).rejects.toThrow();
      const settled = await undecided();
      expect(await send(settled, 0)).toEqual({ ok: true });
      await expect(database.db.run("update rewards.redemptions set status = 'Returning', points_back = 5, returning_at = now() where id = $1", [settled.redemptionId])).rejects.toThrow("staff have settled these points");
      for (const change of ["update rewards.redemption_settlements set reason = 'x'", "delete from rewards.redemption_settlements"]) await expect(database.db.run(change)).rejects.toThrow();
    });
  });
});
