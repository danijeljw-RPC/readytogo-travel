import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/lib/db.ts";
import { addEntry } from "../src/rewards/ledger.ts";
import { publishSmallestUse, smallestUseAt } from "../src/rewards/redemption-settings.ts";
import { pointsForRefund } from "../src/rewards/redemptions.ts";
import { useDatabase } from "./harness.ts";
import { described, expectSchema, schemas } from "./openapi.ts";
import { emptyTables, givePoints, joinProgramme, Nuitee, setUpProgramme, startMember } from "./points-at-checkout.ts";

describe("redemptions in the database", () => {
  const database = useDatabase();
  const at = new Date("2026-12-28T00:00:00.000Z");
  let customerId: string;
  const addCustomer = (id: string) => database.db.run(
    `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
     values ($1::uuid, $1::text, 'Active', 'en-AU', 'AUD', now(), 'test', now(), now())`, [id]);
  beforeEach(async () => {
    await database.db.run(emptyTables);
    await setUpProgramme(database.db);
    customerId = randomUUID();
    await addCustomer(customerId);
    await joinProgramme(database.db, customerId);
    await givePoints(database.db, customerId, 5000);
  });

  const row = (change: object = {}) => ({
    id: randomUUID(), customer_id: customerId, checkout_session_id: randomUUID(), component_booking_id: randomUUID(), revision: 1, status: "Held", points: 2000, points_per_aud: 100, amount: 20,
    voucher_code: `RTGP-${randomUUID().slice(0, 10)}`, attempted_at: at, created_at: at, ...change,
  });
  const insert = (db: Db, values: Record<string, unknown>) => db.run(
    `insert into rewards.redemptions (${Object.keys(values).join()}) values (${Object.keys(values).map((_, index) => `$${index + 1}`).join()})`, Object.values(values));
  const entry = (db: Db, redemptionId: string, kind: "Reserved" | "Released" | "Redeemed" | "Returned", change: object = {}) => addEntry(db, {
    customerId, redemptionId, kind, dedupeKey: randomUUID(), createdAt: at, ...{
      Reserved: { available: -2000, reserved: 2000 }, Released: { available: 2000, reserved: -2000 }, Redeemed: { reserved: -2000 }, Returned: { available: 500 },
    }[kind], ...change,
  });
  const set = (db: Db, id: string, change: string) => db.run(`update rewards.redemptions set ${change} where id = '${id}'`);
  const held = async (change: object = {}, moved: object = {}) => {
    const values = row(change);
    await database.db.transaction(async (tx) => {
      await insert(tx, values);
      await entry(tx, values.id, "Reserved", moved);
    });
    return values.id;
  };
  const taken = async () => {
    const id = await held();
    await set(database.db, id, "voucher_asked_at = now()");
    await set(database.db, id, "supplier_voucher_id = 1");
    await database.db.transaction(async (tx) => {
      await set(tx, id, "status = 'Taken', taken_at = now()");
      await entry(tx, id, "Redeemed");
    });
    return id;
  };
  const returning = async () => {
    const id = await taken();
    await set(database.db, id, "status = 'Returning', returning_at = now(), points_back = 500");
    return id;
  };
  const asked = "voucher_asked_at = '2026-12-28T00:00:00Z'";
  const back = "status = 'Returned', returned_at = now()";
  const off = `${back}, voucher_off_at = now()`;
  const close = () => database.db.run("update consumer.customers set status = 'Closed' where id = $1", [customerId]);

  it("lets points be held, taken and partly returned", async () => {
    const id = await returning();
    await database.db.transaction(async (tx) => {
      await set(tx, id, off);
      await entry(tx, id, "Returned");
    });
    await expect(set(database.db, id, "tried_at = now()")).rejects.toThrow("does not change");
    await expect(entry(database.db, id, "Returned")).rejects.toMatchObject({ constraint: "entries_redemption_returned_idx" });
  });

  it.each([
    [{ amount: 20.01 }, "redemptions_worth_check"], [{ points: 0 }, "redemptions_points_check"], [{ amount: 0, points: 1 }, "redemptions_amount_check"], [{ status: "Taken" }, "starts as Held"],
    [{ supplier_voucher_id: 5 }, "starts as Held"], [{ voucher_asked_at: at }, "starts as Held"], [{ customer_id: randomUUID() }, "redemptions_customer_id_fkey"],
  ])("refuses a redemption with %j", async (change, problem) => {
    await expect(insert(database.db, row(change))).rejects.toThrow(problem);
  });

  it("refuses a second open one for a checkout, and a voucher code twice", async () => {
    const checkout_session_id = randomUUID();
    await held({ checkout_session_id, voucher_code: "RTGP-ONCE" });
    await expect(insert(database.db, row({ checkout_session_id }))).rejects.toMatchObject({ constraint: "redemptions_one_open_idx" });
    await expect(insert(database.db, row({ voucher_code: "RTGP-ONCE" }))).rejects.toMatchObject({ constraint: "redemptions_voucher_code_key" });
  });

  it("refuses a redemption without its points, and points without their redemption", async () => {
    await givePoints(database.db, customerId, 5000);
    await expect(insert(database.db, row())).rejects.toThrow("does not agree");
    const id = await held();
    await expect(entry(database.db, id, "Released")).rejects.toThrow("does not agree");
    await expect(entry(database.db, id, "Redeemed")).rejects.toThrow("does not agree");
    await expect(entry(database.db, id, "Reserved")).rejects.toMatchObject({ constraint: "entries_redemption_held_idx" });
    await expect(entry(database.db, id, "Returned", { available: 2000 })).rejects.toThrow("own customer or points");
    await expect(entry(database.db, id, "Released", { available: 1999, reserved: -1999 })).rejects.toThrow("own customer or points");
    await set(database.db, id, `${asked}, supplier_voucher_id = 1`);
    await expect(set(database.db, id, "status = 'Taken', taken_at = now()")).rejects.toThrow("does not agree");
    await set(database.db, id, "status = 'Returning', returning_at = now(), points_back = 2000");
    await expect(set(database.db, id, off)).rejects.toThrow("does not agree");
    const isTaken = await taken();
    await expect(entry(database.db, isTaken, "Released")).rejects.toMatchObject({ constraint: "entries_redemption_settled_idx" });
    const other = await returning();
    await expect(set(database.db, other, off)).rejects.toThrow("does not agree");
    await expect(entry(database.db, other, "Returned")).rejects.toThrow("does not agree");
  });

  it("refuses points of a redemption for somebody else, or for a payout too", async () => {
    const id = await held();
    const other = randomUUID();
    await addCustomer(other);
    await joinProgramme(database.db, other);
    await givePoints(database.db, other, 5000);
    await database.db.transaction(async (tx) => {
      const values = row({ customer_id: other });
      await insert(tx, values);
      await entry(tx, values.id, "Reserved", { customerId: other });
    });
    await expect(entry(database.db, id, "Released", { customerId: other })).rejects.toThrow("own customer or points");
    await expect(database.db.transaction(async (tx) => {
      const values = row();
      await insert(tx, values);
      await entry(tx, values.id, "Released");
    })).rejects.toThrow("were not held");
    for (const [kind, available, reserved, redemption] of [["Reserved", -5, 5, null], ["Adjusted", 5, 0, id], ["Returned", 5, 0, null]]) {
      await expect(database.db.run(
        `insert into rewards.entries (customer_id, number, kind, available, pending, reserved, redemption_id, reason, actor_subject, dedupe_key, created_at)
         values ($1, 99, $2, $3, 0, $4, $5, 'x', 'staff', 'x', now())`, [customerId, kind, available, reserved, redemption]), String(kind)).rejects.toThrow();
    }
  });

  it.each([
    ["points = 1000, amount = 10", "does not change"], ["voucher_code = 'OTHER'", "does not change"], ["customer_id = gen_random_uuid()", "does not change"], ["revision = 2", "does not change"],
    ["status = 'Taken', taken_at = now()", "redemptions_taken_check"], ["status = 'Taken'", "redemptions_steps_check"], ["status = 'Returned', returned_at = now()", "does not go from Held to Returned"],
    ["status = 'Returning', returning_at = now(), points_back = 500", "redemptions_back_check"], ["status = 'Returning', returning_at = now()", "redemptions_back_check"],
    ["returned_at = now()", "redemptions_returned_check"], ["points_back = 2000", "redemptions_back_check"],
  ])("refuses to change a held one with %s", async (change, problem) => {
    await expect(set(database.db, await held(), change)).rejects.toThrow(problem);
  });

  it("refuses to change what was saved of a step, or to go back", async () => {
    const id = await returning();
    for (const [change, problem] of [
      ["supplier_voucher_id = 2", "saved once"], ["taken_at = taken_at + interval '1 second'", "saved once"], ["returning_at = returning_at + interval '1 second'", "saved once"], ["points_back = 600", "what goes back"],
      ["status = 'Taken'", "does not go from Returning to Taken"], ["status = 'Held'", "does not go from Returning to Held"],
    ] as const) await expect(set(database.db, id, change), change).rejects.toThrow(problem);
    const never = await held();
    await set(database.db, never, `${asked}, supplier_voucher_id = 3`);
    await set(database.db, never, "status = 'Returning', returning_at = now(), points_back = 2000");
    await expect(set(database.db, never, "taken_at = now()")).rejects.toThrow("are not taken");
    await expect(set(database.db, never, "points_back = 0")).rejects.toThrow("what goes back");
    await expect(database.db.run("delete from rewards.redemptions where id = $1", [never])).rejects.toMatchObject({ code: "P0001" });
    // Only a closed account gets nothing back after all.
    await expect(set(database.db, id, `${off}, points_back = 0`)).rejects.toThrow("what goes back");
    await close();
    await set(database.db, id, `${off}, points_back = 0`);
  });

  it("refuses to give points back while their voucher may still work", async () => {
    const id = await held();
    await set(database.db, id, asked);
    await set(database.db, id, "status = 'Returning', returning_at = now(), points_back = 2000");
    await expect(set(database.db, id, back)).rejects.toMatchObject({ constraint: "redemptions_off_check" });
    await expect(set(database.db, id, `${back}, voucher_asked_at = null`)).rejects.toThrow("may exist");
    await database.db.transaction(async (tx) => {
      await set(tx, id, off);
      await entry(tx, id, "Released");
    });
    const never = await held();
    await expect(set(database.db, never, "supplier_voucher_id = 4")).rejects.toMatchObject({ constraint: "redemptions_voucher_check" });
    await expect(set(database.db, never, "voucher_off_at = now()")).rejects.toMatchObject({ constraint: "redemptions_voucher_check" });
    await set(database.db, never, "status = 'Returning', returning_at = now(), points_back = 2000");
    await database.db.transaction(async (tx) => {
      await set(tx, never, back);
      await entry(tx, never, "Released");
    });
  });

  it("keeps a voucher off until it is asked for again, which only held points allow", async () => {
    const id = await held();
    await set(database.db, id, `${asked}, voucher_off_at = now()`);
    for (const change of ["voucher_off_at = null", "voucher_off_at = voucher_off_at + interval '1 second'"]) {
      await expect(set(database.db, id, change), change).rejects.toThrow("stays off");
    }
    await set(database.db, id, "voucher_off_at = null, voucher_asked_at = voucher_asked_at + interval '1 minute'");
    await set(database.db, id, "voucher_off_at = now(), status = 'Returning', returning_at = now(), points_back = 2000");
    await expect(set(database.db, id, "voucher_off_at = null, voucher_asked_at = voucher_asked_at + interval '1 minute'")).rejects.toThrow("stays off");
  });

  it("refuses to owe no points, and to hold more than there are", async () => {
    const id = await taken();
    await expect(set(database.db, id, "status = 'Returning', returning_at = now(), points_back = 0")).rejects.toThrow("when there are some");
    await expect(held({ points: 3001, amount: 30.01 }, { available: -3001, reserved: 3001 })).rejects.toThrow("more points are held than there are");
    await held({ points: 3000, amount: 30 }, { available: -3000, reserved: 3000 });
  });

  describe("the smallest number of points", () => {
    const services = { get db() { return database.db; }, now: () => at };
    const publish = (points: number | null, reason = "Start small", requestId = randomUUID()) => publishSmallestUse(services, "staff-7", points, reason, requestId);

    it("is saved with who set it, when and why, once for each request", async () => {
      const requestId = randomUUID();
      expect(await publish(500, "Start small", requestId)).toMatchObject({ ok: true });
      expect(await publish(500, "Start small", requestId)).toMatchObject({ ok: true });
      expect(await smallestUseAt(database.db, at)).toBe(500);
      expect(await database.db.query("select minimum_points, reason, created_by, created_at from rewards.redemption_settings where created_by = 'staff-7'"))
        .toEqual([{ minimum_points: 500, reason: "Start small", created_by: "staff-7", created_at: at }]);
      expect(await publish(null, "Pause")).toMatchObject({ ok: true });
      expect(await smallestUseAt(database.db, new Date(at.getTime() + 1000))).toBeNull();
    });
    it.each([[0, "Why"], [-1, "Why"], [1.5, "Why"], [2 ** 53, "Why"]])("refuses %s", async (points, reason) => {
      expect(await publish(points, reason)).toMatchObject({ ok: false, code: "redemption_minimum_invalid" });
    });
    it("needs a reason, and never changes afterwards", async () => {
      expect((await publish(500, " ")).ok).toBe(false);
      await expect(database.db.run("update rewards.redemption_settings set minimum_points = 1")).rejects.toThrow();
      await expect(database.db.run("delete from rewards.redemption_settings")).rejects.toThrow();
    });
  });

  it("keeps a price from having a coupon and points, points that are not its discount, or less than AUD 1.00", async () => {
    const nuitee = new Nuitee();
    const { choose, checkout } = await startMember(database.db, nuitee);
    await choose(2000);
    for (const change of ["points = null", "points = null, points_per_aud = null", "points = 1000", "points_per_aud = null", "discount = 0", "coupon_id = gen_random_uuid()", "points = null, points_per_aud = null, coupon_id = null", "transaction_currency = 'USD'"]) {
      await expect(database.db.run(`update booking.checkout_revisions set ${change} where checkout_session_id = $1 and points is not null`, [checkout.id]), change).rejects.toMatchObject({ code: "23514" });
    }
    await expect(database.db.run("update booking.checkout_revisions set points = 73382, discount = 733.82, total = 0.99 where checkout_session_id = $1 and points is not null", [checkout.id]))
      .rejects.toMatchObject({ constraint: "checkout_revisions_points_worth_check" });
  });

  it.each([[2327, 23926, 47852, 1163.5], [1, 1, 3, 0.333], [2 ** 53 - 1, 99, 100, 8917127262193581], [10, 200, 100, 10], [10, -1, 100, 0]])("returns of %s points, with %s of %s refunded: %s", (points, refund, price, back) => {
    expect(pointsForRefund(points, refund, price)).toBe(back);
  });

  it("answers with the types docs/api/openapi.json names", async () => {
    const nuitee = new Nuitee();
    const { app, checkout, choose, look, accept, pay } = await startMember(database.db, nuitee);
    const path = "/checkouts/{checkoutId}/points";
    const answer = (method: string, at: string) => described(method, at).responses["200"]!.content!["application/json"]!.schema;
    expect(answer("PUT", path)).toEqual({ $ref: "#/components/schemas/CheckoutResponse" });
    expectSchema(described("PUT", path).requestBody!.content["application/json"]!.schema, [{ points: 5 }, { points: null }], "request");
    const usable = await look();
    const before = await app.get(checkout);
    await choose(2000);
    await accept();
    await pay();
    const after = await app.get(checkout);
    expectSchema(schemas.CheckoutRevisionResponse!.properties!.points!, [before.currentRevision.points, after.currentRevision.points], "revision");
    expectSchema(schemas.CheckoutComponentResponse!.properties!.points!, [before.components[0].points, after.components[0].points], "component");
    await database.db.run("truncate rewards.point_values cascade");
    expectSchema(answer("GET", path), [usable, await look()], "options");
  });
});
