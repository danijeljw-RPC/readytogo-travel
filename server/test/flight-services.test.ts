import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { changeServices, settleServices } from "../src/booking/flight-services.ts";
import { askServices, findHeld, findPrebook, listReplaced } from "../src/booking/prebooks.ts";
import { abandonPayment } from "../src/booking/service.ts";
import { loadCheckout } from "../src/booking/store.ts";
import { sweepCheckouts } from "../src/booking/sweep.ts";
import type { SelectedService } from "../src/search/facts.ts";
import { requireCustomerFunded } from "../src/suppliers/payment-policy.ts";
import { useDatabase } from "./harness.ts";
import { type JourneyCheckout, paymentRequest, startJourney } from "./journey.ts";
import { recording } from "./supplier-stub.ts";

const attach = "POST /v3.0/flights/prebooks/flight-prebook-1/services";
const look = "GET /v3.0/flights/prebooks/flight-prebook-1";
const book = "POST /v3.0/flights/bookings/";

/** What Nuitée answers after the nth change: always another payment, for another total. */
const held = (n: number, price: number, services?: { passengerIndex: number; serviceId: string; quantity: number }[]) => ({
  data: [{ prebookId: "flight-prebook-1", transactionId: `transaction-${n}`, secretKey: `pi_test${n}_secret_test${n}`, price, currency: "AUD", ...(services ? { booking: { selectedServices: services } } : {}) }],
});

describe("seats and bags of a held flight", () => {
  const database = useDatabase();
  beforeEach(async () => {
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.operational_cases cascade");
    for (const level of ["warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
    return () => { vi.restoreAllMocks(); };
  });

  /** A flight that is held and waits for its payment. Each payment has its own state at the processor. */
  const start = async () => {
    const app = startJourney(database.db);
    const paid: Record<number, string> = { 2: "requires_payment_method", 3: "requires_payment_method", 4: "requires_payment_method" };
    const amounts: Record<number, number> = { 2: 11936, 3: 16436, 4: 11936 };
    for (const n of [2, 3, 4]) app.supplier.answer(`GET /v1/payment_intents/pi_test${n}`, async () => Response.json({ status: paid[n], currency: "aud", amount: amounts[n] }));
    app.supplier.reply(attach, recording("flight-services"));
    const checkout = await app.acceptOffer(false);
    const oldPage = await app.openPayment(checkout);
    const { travellerId } = checkout;
    const wanted: SelectedService[] = [{ travellerId, serviceId: "seat-12A", quantity: 1 }, { travellerId, serviceId: "bag-20kg", quantity: 1 }];
    const change = async (services: SelectedService[], { revision, key = randomUUID() as string }: { revision?: number; key?: string } = {}) => {
      const current = (await loadCheckout(database.db, checkout.id))!;
      const result = await changeServices(app.services, current, revision ?? current.revisions.at(-1)!.number, services, key);
      return { status: result.status, code: result.errorCode };
    };
    const payAgain = async () => {
      app.advance(1);
      await app.accept(await app.get(checkout));
      return app.openPayment(checkout);
    };
    return { ...app, checkout, oldPage, wanted, change, payAgain, pays: (n: number) => { paid[n] = "succeeded"; } };
  };
  const cases = () => database.db.query<{ reason: string }>("select reason from booking.operational_cases");
  const listPayments = async () => (await database.db.query<{ reference: string }>("select payment_reference as reference from booking.supplier_prebooks order by created_at")).map(({ reference }) => reference);
  const payments = async (checkout: JourneyCheckout) => (await loadCheckout(database.db, checkout.id))!.payments.map(({ status, amount, failureCode }) => [status, amount, failureCode]);

  it("are sent as one whole set, and replace total, selection and payment together", async () => {
    const app = await start();
    expect(await app.change(app.wanted)).toEqual({ status: 200, code: null });
    expect(app.supplier.last(attach).body).toEqual({ selectedServices: [{ passengerIndex: 0, serviceId: "seat-12A", quantity: 1 }, { passengerIndex: 0, serviceId: "bag-20kg", quantity: 1 }] });
    const changed = await app.get(app.checkout);
    expect(changed).toMatchObject({ status: "AwaitingAcceptance", currentRevision: { number: 2, total: 164.36 } });
    expect(JSON.stringify(changed)).not.toMatch(/seat-12A|pi_test3|transaction-3/);
    expect(await findHeld(database.db, app.checkout.id)).toMatchObject({ amount: 164.36, supplierTransactionId: "transaction-3", services: app.wanted, askedServices: null });
    expect(await payments(app.checkout)).toEqual([["Failed", 119.36, "payment_replaced"]]);

    // The consent from before is for another total.
    const early = await app.send("POST", `/checkouts/${app.checkout.id}/payment-session`, paymentRequest(app.checkout));
    expect([early.status, early.body.code]).toEqual([409, "checkout_not_ready_for_payment"]);
    const page = await app.payAgain();
    expect(page).not.toBe(app.oldPage);
    const shown = await app.page(page);
    expect(shown.body).toContain("pi_test3_secret_test3");
    expect(shown.body).toContain("164.36");
    expect(app.supplier.count("POST /v3.0/flights/prebooks")).toBe(1);

    app.pays(3);
    expect((await app.send("POST", `${page}/complete`)).body.status).toBe("pending");
    expect(app.supplier.last(book).body).toMatchObject({ payment: { method: "TRANSACTION_ID", transactionId: "transaction-3" } });
    expect(app.supplier.count(book)).toBe(1);
  });

  it("can all be taken off again", async () => {
    const app = await start();
    await app.change(app.wanted);
    app.supplier.reply(attach, held(4, 119.36, []));
    expect(await app.change([])).toEqual({ status: 200, code: null });
    expect(app.supplier.last(attach).body).toEqual({ selectedServices: [] });
    expect(await findHeld(database.db, app.checkout.id)).toMatchObject({ amount: 119.36, supplierTransactionId: "transaction-4", services: [] });
    expect((await listReplaced(database.db, app.checkout.id)).map(({ supplierTransactionId }) => supplierTransactionId)).toEqual(["transaction-2", "transaction-3"]);
    app.pays(4);
    expect((await app.send("POST", `${await app.payAgain()}/complete`)).body.status).toBe("pending");
    expect(app.supplier.last(book).body.payment.transactionId).toBe("transaction-4");
  });

  it("are sent once for the same choice and for the same request", async () => {
    const app = await start();
    const key = randomUUID();
    await app.change(app.wanted, { revision: 1, key });
    expect(await app.change(app.wanted, { revision: 1, key })).toEqual({ status: 200, code: null });
    expect(await app.change([...app.wanted].reverse())).toEqual({ status: 200, code: null });
    expect(app.supplier.count(attach)).toBe(1);
  });

  it("are changed by one of two windows, and the other is told", async () => {
    const app = await start();
    const results = await Promise.all([app.change(app.wanted, { revision: 1 }), app.change(app.wanted.slice(0, 1), { revision: 1 })]);
    expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(app.supplier.count(attach)).toBe(1);
    expect((await app.get(app.checkout)).currentRevision.number).toBe(2);
    expect(await app.change([], { revision: 1 })).toEqual({ status: 409, code: "checkout_revision_changed" });
  });

  it("take the old payment page out of use, without touching the new one", async () => {
    const app = await start();
    expect((await app.page(`${app.oldPage}/standing`)).body).toEqual({ isCurrent: true });
    await app.change(app.wanted);
    expect((await app.page(`${app.oldPage}/standing`)).body).toEqual({ isCurrent: false });
    const old = await app.page(app.oldPage);
    expect(old.status).toBe(410);
    expect(old.body).toContain("Your seats or bags have changed");
    expect(old.body).not.toContain("pi_test2_secret_test2");
    const page = await app.payAgain();
    for (const path of ["complete", "complete", "cancel"]) expect((await app.send("POST", `${app.oldPage}/${path}`)).body.status, path).toBe("unpaid");
    expect((await app.get(app.checkout)).status).toBe("PaymentPending");
    expect((await app.page(page)).status).toBe(200);
    expect(app.supplier.count(book)).toBe(0);
    expect(await cases()).toEqual([]);
  });

  it("never let money in the old payment pay for anything, and give it to staff once", async () => {
    const app = await start();
    await app.change(app.wanted);
    app.pays(2);
    await app.accept(await app.get(app.checkout));
    // Nobody is asked to pay a second time.
    const refused = await app.send("POST", `/checkouts/${app.checkout.id}/payment-session`, {});
    expect([refused.status, refused.body.code]).toEqual([409, "replaced_payment_taken"]);
    for (let times = 0; times < 2; times++) expect((await app.send("POST", `${app.oldPage}/complete`)).body.status).toBe("support");
    app.advance(20);
    await sweepCheckouts(app.services);
    expect((await app.page(app.oldPage)).body).toContain("Please do not pay again");
    expect(app.supplier.count(book)).toBe(0);
    expect(await cases()).toEqual([{ reason: "replaced_payment_taken" }]);
  });

  it("have late money found without the customer", async () => {
    const app = await start();
    await app.change(app.wanted);
    await sweepCheckouts(app.services);
    expect(await cases()).toEqual([]);
    app.pays(2);
    app.advance(16);
    await sweepCheckouts(app.services);
    expect(await cases()).toEqual([{ reason: "replaced_payment_taken" }]);
  });

  it("are left alone once the payment was made", async () => {
    const app = await start();
    app.pays(2);
    expect(await app.change(app.wanted)).toEqual({ status: 409, code: "payment_already_started" });
    expect(app.supplier.count(attach)).toBe(0);
    expect((await app.send("POST", `${app.oldPage}/complete`)).body.status).toBe("pending");
    expect(await app.change(app.wanted)).toEqual({ status: 409, code: "flight_not_held" });
  });

  it.each<[string, number, object, string]>([
    ["a seat that is gone", 400, { code: 44012, message: "seat unavailable" }, "flight_services_unavailable"],
    ["a seat that the airline has just sold", 502, { code: 54003, message: "seat unavailable" }, "flight_services_unavailable"],
    ["things that do not go together", 400, { code: 44019, message: "service conflict" }, "flight_services_unavailable"],
    ["a hold that has ended", 404, { code: 44004, message: "not found" }, "checkout_offer_unavailable"],
  ])("change nothing for %s", async (_, status, error, code) => {
    const app = await start();
    app.supplier.reply(attach, { error }, status);
    expect(await app.change(app.wanted)).toEqual({ status: 409, code });
    expect(app.supplier.count(attach)).toBe(1);
    expect((await app.get(app.checkout))).toMatchObject({ status: "PaymentPending", currentRevision: { number: 1, total: 119.36 } });
    app.pays(2);
    expect((await app.send("POST", `${app.oldPage}/complete`)).body.status).toBe("pending");
    expect(app.supplier.last(book).body.payment.transactionId).toBe("transaction-2");
  });

  describe("without an answer", () => {
    it("are looked up, and not sent again when they were attached", async () => {
      const app = await start();
      app.supplier.fail(attach);
      app.supplier.reply(look, recording("flight-services"));
      expect(await app.change(app.wanted)).toEqual({ status: 200, code: null });
      expect([app.supplier.count(attach), app.supplier.count(look)]).toEqual([1, 1]);
      expect(await findHeld(database.db, app.checkout.id)).toMatchObject({ amount: 164.36, supplierTransactionId: "transaction-3", services: app.wanted });
    });

    it("are sent once more when they were not", async () => {
      const app = await start();
      app.supplier.reply(look, held(2, 119.36));
      let attempt = 0;
      app.supplier.answer(attach, async () => {
        if (++attempt === 1) throw new TypeError("connection reset");
        return new Response(recording("flight-services"));
      });
      expect(await app.change(app.wanted)).toEqual({ status: 200, code: null });
      expect(app.supplier.count(attach)).toBe(2);
    });

    it("do not count as refused when only the second attempt was", async () => {
      const app = await start();
      let attempt = 0;
      app.supplier.answer(attach, async () => {
        if (++attempt === 1) throw new TypeError("connection reset");
        return Response.json({ error: { code: 44007, message: "conflict" } }, { status: 409 });
      });
      app.supplier.fail(look);
      expect(await app.change(app.wanted)).toEqual({ status: 502, code: "supplier_unavailable" });
      expect((await findHeld(database.db, app.checkout.id))!.askedServices).not.toBeNull();
    });

    /** Nobody knows whether the supplier has changed it. */
    const startInDoubt = async () => {
      const app = await start();
      app.supplier.fail(attach);
      app.supplier.fail(look);
      expect(await app.change(app.wanted)).toEqual({ status: 502, code: "supplier_unavailable" });
      return app;
    };

    it("keep everyone from paying and booking until it is known", async () => {
      const app = await startInDoubt();
      app.pays(2);
      expect((await app.page(app.oldPage)).status).toBe(410);
      expect((await app.send("POST", `${app.oldPage}/complete`)).status).toBe(502);
      expect((await app.send("POST", `${app.oldPage}/cancel`)).status).toBe(502);
      const returned = await app.send("POST", `/checkouts/${app.checkout.id}/payment-return`, { completionReference: "x" });
      expect([returned.status, returned.body.code]).toEqual([409, "flight_services_changing"]);
      await app.send("POST", `/checkouts/${app.checkout.id}/recover`, {});
      await app.send("POST", `/checkouts/${app.checkout.id}/book`, {});
      expect(await app.change(app.wanted)).toEqual({ status: 409, code: "flight_services_changing" });
      app.advance(5);
      await sweepCheckouts(app.services);
      expect(app.supplier.count(book)).toBe(0);
      expect(await payments(app.checkout)).toEqual([["ActionRequired", 119.36, null]]);
    });

    it("are taken over once the supplier says that they were attached, and an old payment goes to staff", async () => {
      const app = await startInDoubt();
      app.pays(2);
      app.supplier.reply(look, recording("flight-services"));
      app.advance(5);
      await sweepCheckouts(app.services);
      expect(await app.get(app.checkout)).toMatchObject({ status: "AwaitingAcceptance", currentRevision: { total: 164.36 } });
      expect(app.supplier.count(book)).toBe(0);
      expect(await cases()).toEqual([{ reason: "replaced_payment_taken" }]);
    });

    it("have their turn, however many others stay unanswered", async () => {
      const app = await startInDoubt();
      const original = (await findHeld(database.db, app.checkout.id))!;
      await database.db.run(
        `insert into booking.supplier_prebooks select (jsonb_populate_record(p, jsonb_build_object('id', gen_random_uuid(), 'operation_key', 'other-' || n, 'payment_reference', 'other-' || n,
           'browser_token_hash', 'other-' || n, 'supplier_prebook_id', 'other', 'asked_at', p.asked_at + interval '1 minute'))).* from booking.supplier_prebooks p, generate_series(1, 50) n where p.id = $1`, [original.id]);
      app.supplier.fail("GET /v3.0/flights/prebooks/other");
      app.supplier.reply(look, held(2, 119.36));
      app.advance(10);
      await sweepCheckouts(app.services);
      app.advance(1);
      await sweepCheckouts(app.services);
      expect((await findPrebook(database.db, original.id))!.askedServices).toBeNull();
    });

    it("are forgotten once the supplier says that nothing has changed, and a payment made meanwhile counts", async () => {
      const app = await startInDoubt();
      app.pays(2);
      app.supplier.reply(look, held(2, 119.36));
      app.advance(5);
      expect((await app.send("POST", `${app.oldPage}/complete`)).body.status).toBe("pending");
      expect(app.supplier.last(book).body.payment.transactionId).toBe("transaction-2");
      expect(await cases()).toEqual([]);
    });
  });

  it.each([["nothing had changed", held(2, 119.36)], ["another change was made", recording("flight-services")]])("wait for a newer change when a slow look at an older one says that %s", async (_, answer) => {
    const app = await start();
    app.supplier.fail(attach);
    app.supplier.fail(look);
    await app.change(app.wanted);
    app.advance(5);
    const older = (await findHeld(database.db, app.checkout.id))!;
    const newer = [app.wanted[0]!];
    let looks = 0;
    app.supplier.answer(look, async () => {
      if (++looks > 1) return Response.json(held(2, 119.36));
      // Meanwhile someone else finds out, and the customer chooses again.
      expect(await settleServices(app.services, older)).toBe("Unchanged");
      app.advance(1);
      expect(await askServices(database.db, older.id, newer, app.services.now())).toBe(true);
      return typeof answer === "string" ? new Response(answer) : Response.json(answer);
    });
    expect(await settleServices(app.services, older)).toBe("Unknown");
    expect(await findHeld(database.db, app.checkout.id)).toMatchObject({ id: older.id, askedServices: newer, replacedAt: null });
  });

  it.each([false, true])("keep an old page from cancelling what another window chose while it waited (payment opened again: %s)", async (isOpened) => {
    const app = await start();
    app.supplier.fail(attach);
    app.supplier.fail(look);
    await app.change(app.wanted);
    app.advance(5);
    app.supplier.reply(look, held(2, 119.36));
    app.supplier.reply(attach, held(3, 164.36));
    let newPage = "";
    const db: typeof database.db = Object.assign(Object.create(database.db), {
      run: async (sql: string, params?: unknown[]) => {
        const count = await database.db.run(sql, params);
        if (sql.includes("asked_services = null") && !sql.includes("replaced_at")) {
          expect(await app.change(app.wanted)).toEqual({ status: 200, code: null });
          if (isOpened) newPage = await app.payAgain();
        }
        return count;
      },
    });
    const [old] = await listPayments();
    expect(await abandonPayment({ ...app.services, db }, app.checkout.id, old!)).toBeNull();
    const now = await app.get(app.checkout);
    expect([now.status, now.currentRevision.total]).toEqual([isOpened ? "PaymentPending" : "AwaitingAcceptance", 164.36]);
    if (isOpened) expect((await app.page(newPage)).status).toBe(200);
  });

  it("keep an old page from cancelling while another window's change is on its way", async () => {
    const app = await start();
    app.supplier.fail(attach);
    app.supplier.fail(look);
    let isChanged = false;
    // The moment after the cancellation has read the booking, and before it asks about the payment.
    const before = async (sql: string) => {
      if (isChanged || !sql.includes("idempotency_records")) return;
      isChanged = true;
      expect(await app.change(app.wanted)).toEqual({ status: 502, code: "supplier_unavailable" });
    };
    const { db: real } = database;
    const db: typeof real = Object.assign(Object.create(real), {
      run: async (sql: string, params?: unknown[]) => { await before(sql); return real.run(sql, params); },
      one: async (sql: string, params?: unknown[]) => { await before(sql); return real.one(sql, params); },
      query: async (sql: string, params?: unknown[]) => { await before(sql); return real.query(sql, params); },
    });
    const [old] = await listPayments();
    await expect(abandonPayment({ ...app.services, db }, app.checkout.id, old!)).rejects.toThrow("payment_check_unavailable");
    expect(isChanged).toBe(true);
    expect((await app.get(app.checkout)).status).toBe("PaymentPending");
    app.supplier.reply(look, recording("flight-services"));
    app.advance(5);
    await sweepCheckouts(app.services);
    expect(await app.get(app.checkout)).toMatchObject({ status: "AwaitingAcceptance", currentRevision: { total: 164.36 } });
  });

  it("are not overwritten by a window that waited for an older change while another one chose again", async () => {
    const app = await start();
    app.supplier.fail(attach);
    app.supplier.fail(look);
    await app.change(app.wanted);
    app.advance(5);
    app.supplier.reply(look, held(2, 119.36));
    app.supplier.reply(attach, held(3, 164.36));
    const seen = (await loadCheckout(database.db, app.checkout.id))!;
    const [other, mine] = [[app.wanted[0]!], [app.wanted[1]!]];
    // The moment in which the older change is settled, and before this window reads the booking again.
    const db: typeof database.db = Object.assign(Object.create(database.db), {
      run: async (sql: string, params?: unknown[]) => {
        const count = await database.db.run(sql, params);
        if (sql.includes("asked_services = null") && !sql.includes("replaced_at")) expect(await app.change(other)).toEqual({ status: 200, code: null });
        return count;
      },
    });
    const result = await changeServices({ ...app.services, db }, seen, seen.revisions.at(-1)!.number, mine, randomUUID());
    expect([result.status, result.errorCode]).toEqual([409, "checkout_revision_changed"]);
    expect(app.supplier.count(attach)).toBe(3);
    expect(await findHeld(database.db, app.checkout.id)).toMatchObject({ services: other, askedServices: null });
  });

  it("are not taken from an answer without another payment", async () => {
    const app = await start();
    app.supplier.reply(attach, held(2, 164.36));
    app.supplier.reply(look, held(2, 164.36));
    expect(await app.change(app.wanted)).toEqual({ status: 502, code: "supplier_unavailable" });
    expect((await app.get(app.checkout)).currentRevision).toMatchObject({ number: 1, total: 119.36 });
  });

  it("are refused for someone else, twice or in a wrong number", async () => {
    const app = await start();
    const [seat] = app.wanted as [SelectedService];
    for (const services of [[{ ...seat, travellerId: randomUUID() }], [seat, seat], [{ ...seat, quantity: 0 }], [{ ...seat, quantity: 1.5 }], [{ ...seat, serviceId: " " }]]) {
      expect(await app.change(services)).toEqual({ status: 400, code: "flight_services_invalid" });
    }
    expect(app.supplier.count(attach)).toBe(0);
  });

  it("leave stays and other suppliers alone", async () => {
    for (const [hotel, duffel] of [[true, false], [false, true]] as const) {
      const app = startJourney(database.db, { duffel });
      const checkout = await app.acceptOffer(hotel);
      await app.openPayment(checkout, { gender: "M" });
      const current = (await loadCheckout(database.db, checkout.id))!;
      expect(await changeServices(app.services, current, current.revisions.at(-1)!.number, [], randomUUID())).toMatchObject({ status: 409, errorCode: "flight_not_held" });
    }
  });

  it("keep a coupon or points from changing the price that is held", async () => {
    const app = await start();
    await app.change(app.wanted);
    const coupon = await app.send("PUT", `/checkouts/${app.checkout.id}/coupon`, { code: "SAVE10" });
    expect([coupon.status, coupon.body.code]).toEqual([409, "coupon_change_not_allowed"]);
    const points = await app.send("PUT", `/checkouts/${app.checkout.id}/points`, { points: 100 });
    expect([points.status, points.body.code]).toEqual([409, "points_change_not_allowed"]);
  });

  it("end with the hold", async () => {
    const app = await start();
    await app.change(app.wanted);
    app.advance(31);
    const late = await app.send("POST", `/checkouts/${app.checkout.id}/acceptance`, {
      revisionNumber: 2, acceptedTotal: 164.36, currency: "AUD", termsHash: (await app.get(app.checkout)).currentRevision.termsHash, policyVersion: "checkout-v1",
    });
    expect([late.status, late.body.code]).toEqual([409, "checkout_expired"]);
    expect(await app.change([])).toEqual({ status: 409, code: "flight_not_held" });
  });

  it("are only ever sent without another way to pay", () => {
    const allows = (body: unknown) => { try { requireCustomerFunded("LiteAPI", "x", "POST", "flights/prebooks/p1/services", body); return true; } catch { return false; } };
    expect(allows({ selectedServices: [] })).toBe(true);
    for (const body of [undefined, {}, { selectedServices: [], voucherCode: "v" }, { selectedServices: [], payment: { method: "WALLET" } }, { selectedServices: [{ creditLine: true }] }]) expect(allows(body), JSON.stringify(body)).toBe(false);
  });
});
