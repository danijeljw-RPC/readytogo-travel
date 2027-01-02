import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChosenExtra } from "../src/booking/extras.ts";
import { changeServices, settleServices } from "../src/booking/flight-services.ts";
import { askServices, findHeld, findPrebook, listReplaced } from "../src/booking/prebooks.ts";
import { abandonPayment } from "../src/booking/service.ts";
import { loadCheckout } from "../src/booking/store.ts";
import { sweepCheckouts } from "../src/booking/sweep.ts";
import { requireCustomerFunded } from "../src/suppliers/payment-policy.ts";
import { useDatabase } from "./harness.ts";
import { described, expectSchema, schemas } from "./openapi.ts";
import { type JourneyCheckout, paymentRequest, startJourney } from "./journey.ts";
import { recording } from "./supplier-stub.ts";

const attach = "POST /v3.0/flights/prebooks/flight-prebook-1/services";
const look = "GET /v3.0/flights/prebooks/flight-prebook-1";
const book = "POST /v3.0/flights/bookings/";

/** What Nuitée answers after the nth change: always another payment, for another total. */
const held = (n: number, price: number, bookedServices?: object[]) => ({
  data: [{ prebookId: "flight-prebook-1", transactionId: `transaction-${n}`, secretKey: `pi_test${n}_secret_test${n}`, price, currency: "AUD", ...(bookedServices ? { booking: { bookedServices } } : {}) }],
});
const offered = (change: (services: any[]) => void = () => {}) => {
  const reply = JSON.parse(recording("flight-extras"));
  change(reply.data[0].servicesAttachable.groups.flatMap((group: any) => group.services));
  return reply;
};

describe("seats and bags of a held flight", () => {
  const database = useDatabase();
  beforeEach(async () => {
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.operational_cases cascade");
    await allow(true);
    await allow(false, "SeatMaps");
    for (const level of ["warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
    return () => { vi.restoreAllMocks(); };
  });

  const allow = (isOn: boolean, feature = "Extras") => database.db.run(
    `insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, evidence, verified_on, reason, created_by, created_at)
     values (gen_random_uuid(), 'Sandbox', 'LiteAPI', 'AU', $2, $1, case when $1 then 'docs/x' end, case when $1 then '2026-12-28'::date end, 'test', 'test', now())`, [isOn, feature]);

  /** A flight that is held and waits for its payment. Each payment has its own state at the processor. */
  const start = async () => {
    const app = startJourney(database.db);
    const paid: Record<number, string> = { 2: "requires_payment_method", 3: "requires_payment_method", 4: "requires_payment_method" };
    const amounts: Record<number, number> = { 2: 11936, 3: 28224, 4: 11936 };
    for (const n of [2, 3, 4]) app.supplier.answer(`GET /v1/payment_intents/pi_test${n}`, async () => Response.json({ status: paid[n], currency: "aud", amount: amounts[n] }));
    app.supplier.reply(attach, recording("flight-services"));
    // What the supplier says about the hold, until something is sent and after it.
    let [before, after]: (() => Promise<Response>)[] = [async () => Response.json(offered()), async () => Response.json(offered())];
    app.supplier.answer(look, () => (app.supplier.count(attach) === 0 ? before!() : after!()));
    const checkout = await app.acceptOffer(false);
    const oldPage = await app.openPayment(checkout);
    const { travellerId } = checkout;
    const extras = async () => (await app.ok("GET", `/checkouts/${checkout.id}/extras`));
    const wanted: ChosenExtra[] = (await extras()).extras.filter(({ category }: any) => category === "bag").map(({ id }: any) => ({ travellerId, extraId: id, quantity: 1 }));
    const change = async (chosen: ChosenExtra[], { revision, key = randomUUID() as string }: { revision?: number; key?: string } = {}) => {
      const current = (await loadCheckout(database.db, checkout.id))!;
      const { status, body } = await app.send("PUT", `/checkouts/${checkout.id}/extras`, { revisionNumber: revision ?? current.revisions.at(-1)!.number, extras: chosen }, key);
      return { status, code: body.code ?? null };
    };
    const payAgain = async () => {
      app.advance(1);
      await app.accept(await app.get(checkout));
      return app.openPayment(checkout);
    };
    return {
      ...app, checkout, oldPage, wanted, extras, change, payAgain,
      offers: (reply: object) => { before = async () => Response.json(reply); },
      shows: (answer: object | string | null) => { after = async () => { if (answer === null) throw new TypeError("connection reset"); return new Response(typeof answer === "string" ? answer : JSON.stringify(answer)); }; },
      pays: (n: number) => { paid[n] = "succeeded"; },
    };
  };
  const cases = () => database.db.query<{ reason: string }>("select reason from booking.operational_cases");
  const listPayments = async () => (await database.db.query<{ reference: string }>("select payment_reference as reference from booking.supplier_prebooks order by created_at")).map(({ reference }) => reference);
  const payments = async (checkout: JourneyCheckout) => (await loadCheckout(database.db, checkout.id))!.payments.map(({ status, amount, failureCode }) => [status, amount, failureCode]);

  it("are listed without the supplier's own IDs, and what is not sold can only be asked for", async () => {
    const app = await start();
    const found = await app.extras();
    const keys = (value: object) => Object.keys(value).sort();
    for (const [name, sample] of Object.entries({ CheckoutExtrasResponse: found, OfferedExtra: found.extras[0], ExtraBag: found.extras[0].bag, ExtraSegment: found.segments[0], ExtraTraveller: found.travellers[0] })) {
      expect(keys(sample), name).toEqual(keys(schemas[name]!.properties!));
    }
    expect(found).toMatchObject({
      isOpen: true, revisionNumber: 1, currency: "AUD", chosen: [], travellers: [{ travellerId: app.checkout.travellerId, type: "adult", isMinor: false, mayHave: true }],
      segments: [{ origin: "SYD", destination: "MEL", number: "VA898", departure: "2027-03-10T21:30:00" }],
    });
    expect(found.extras.map(({ category, kind, amount, name }: any) => [category, kind, amount, name]).slice(0, 3)).toEqual([
      ["bag", "Prepaid", 81.44, "1st additional bag prepaid"], ["bag", "Prepaid", 81.44, "2nd additional bag prepaid"], ["meal", "OnRequest", null, "MEAL SY"],
    ]);
    expect(found.extras[0]).toMatchObject({ segment: 0, most: 1, bag: { type: "Checked", pieces: 1, weightKg: 23, most: 2 }, seat: null });
    // Seats have a switch of their own.
    expect(found.extras.some(({ category }: any) => category === "seat")).toBe(false);
    expect(JSON.stringify(found)).not.toMatch(/first-|ecc9394d|pi_test/);
    expect(await app.change([{ travellerId: app.checkout.travellerId, extraId: found.extras[2].id, quantity: 1 }])).toEqual({ status: 409, code: "flight_services_unavailable" });

    await app.change(app.wanted);
    expect(await app.extras()).toMatchObject({ isOpen: true, revisionNumber: 2, chosen: expect.arrayContaining(app.wanted) });
  });

  describe("with seats", () => {
    beforeEach(() => allow(true, "SeatMaps"));
    const body = () => offered().data[0];
    const service = (name: string) => body().servicesAttachable.groups.flatMap((group: any) => group.services).find((each: any) => each.name === name);
    /** What the supplier answers once these are on the flight, with what was there before. */
    const attached = (n: number, names: string[], replaced: string[] = []) => {
      const booked = [...names.map((name) => [name, "pending"]), ...replaced.map((name) => [name, "replaced"])].map(([name, status]) => ({ ...service(name!), serviceId: `sent-${name}`, passengerIndex: 0, quantity: 1, status }));
      const extra = names.reduce((sum, name) => sum + service(name).pricing.display.amount, 0);
      const before = body();
      return { data: [{ ...before, transactionId: `transaction-${n}`, secretKey: `pi_test${n}_secret_test${n}`, price: Math.round((119.36 + extra) * 100) / 100, booking: { ...before.booking, bookedServices: booked, selectedServices: [] } }] };
    };
    const bagName = "1st additional bag prepaid";
    const startSeats = async () => {
      const app = await start();
      const { extras } = await app.extras();
      const pick = (...names: string[]): ChosenExtra[] => names.map((name) => ({ travellerId: app.checkout.travellerId, extraId: extras.find((extra: any) => extra.name === name).id, quantity: 1 }));
      const booked = async () => (await app.get(app.checkout)).currentRevision.components[0].extras.map(({ seat, name, amount }: any) => [seat ?? name, amount]);
      const sent = () => app.supplier.last(attach).body.selectedServices.map(({ serviceId }: any) => serviceId);
      return { ...app, found: extras, pick, booked, sent };
    };

    it("are listed with their place, and described", async () => {
      const app = await startSeats();
      const found = await app.extras();
      const noSeat = { ...found, chosen: app.pick(bagName) };
      expect(found.extras.find(({ name }: any) => name === "Seat 3A")).toMatchObject({ category: "seat", kind: "Prepaid", amount: 52.8, segment: 0, most: 1, isAvailable: true, seat: { number: "3A", row: 3, column: "A", type: "ExtraLegroom", position: null }, bag: null });
      const named = { ...found.extras[0], seat: { number: "1A", row: 1, column: "A", type: "Standard", position: "Window" } };
      const plain = { ...found.extras.find(({ bag }: any) => bag), bag: { type: "Other", pieces: 1, weightKg: null, most: null } };
      expectSchema(described("GET", "/checkouts/{checkoutId}/extras").responses["200"]!.content!["application/json"]!.schema, [{ ...noSeat, extras: [...found.extras, named, plain] }], "GET extras");
      app.supplier.reply(attach, attached(3, ["Seat 3A", bagName]));
      await app.change(app.pick("Seat 3A", bagName));
      const { extras } = (await app.get(app.checkout)).currentRevision.components[0];
      expectSchema(schemas["CheckoutExtra"]!, [...extras, { ...extras[0], origin: null, destination: null }], "extras");
    });

    it("show the seat in the booking and on the payment page", async () => {
      const app = await startSeats();
      app.supplier.reply(attach, attached(3, ["Seat 3A", bagName]));
      expect(await app.change(app.pick("Seat 3A", bagName))).toEqual({ status: 200, code: null });
      expect(app.sent()).toEqual(["first-seat-3A", "first-baggage-1st"]);
      expect(await app.booked()).toEqual([["3A", 52.8], [bagName, 81.44]]);
      const page = (await app.page(await app.payAgain())).body;
      for (const text of ["3A · SYD – MEL", `${bagName} · SYD – MEL`]) expect(page).toContain(text);
    });

    it("go from a paid seat to a free one, and come off without the bag", async () => {
      const app = await startSeats();
      app.supplier.reply(attach, attached(3, ["Seat 3A", bagName]));
      await app.change(app.pick("Seat 3A", bagName));
      app.supplier.reply(attach, attached(4, ["Seat 16A", bagName], ["Seat 3A", bagName]));
      expect(await app.change(app.pick("Seat 16A", bagName))).toEqual({ status: 200, code: null });
      expect(app.sent()).toEqual(["first-seat-16A", "first-baggage-1st"]);
      expect([(await app.get(app.checkout)).currentRevision.total, await app.booked()]).toEqual([200.8, [["16A", 0], [bagName, 81.44]]]);

      app.supplier.answer("GET /v1/payment_intents/pi_test4", async () => Response.json({ status: "requires_payment_method", currency: "aud", amount: 20080 }));
      app.supplier.reply(attach, attached(5, [bagName], ["Seat 3A", "Seat 16A", bagName]));
      expect(await app.change(app.pick(bagName))).toEqual({ status: 200, code: null });
      expect(app.sent()).toEqual(["first-baggage-1st"]);
      expect(await app.booked()).toEqual([[bagName, 81.44]]);
    });

    it("stay when a bag comes off", async () => {
      const app = await startSeats();
      app.supplier.reply(attach, attached(3, ["Seat 3A", bagName]));
      await app.change(app.pick("Seat 3A", bagName));
      app.supplier.reply(attach, attached(4, ["Seat 3A"], [bagName]));
      expect(await app.change(app.pick("Seat 3A"))).toEqual({ status: 200, code: null });
      expect([app.sent(), (await app.get(app.checkout)).currentRevision.total, await app.booked()]).toEqual([["first-seat-3A"], 172.16, [["3A", 52.8]]]);
    });

    it("are not sent when somebody else has taken the seat since, or for two at once", async () => {
      const app = await startSeats();
      app.offers(offered((services) => { services.find(({ name }) => name === "Seat 3A").metadata.seat.available = false; }));
      expect(await app.change(app.pick("Seat 3A"))).toEqual({ status: 409, code: "flight_services_unavailable" });
      expect(await app.change(app.pick("Seat 3B", "Seat 3C"))).toEqual({ status: 400, code: "flight_services_invalid" });
      expect(app.supplier.count(attach)).toBe(0);
      // The supplier notices it only when it is asked for.
      app.supplier.reply(attach, { error: { code: 44007, message: "conflict: service conflict" } }, 409);
      expect(await app.change(app.pick("Seat 3B"))).toEqual({ status: 409, code: "flight_services_unavailable" });
    });

    it("are not offered by an airline without a seat map, whose bags still are", async () => {
      const app = await startSeats();
      const reply = offered();
      reply.data[0].servicesAttachable.groups = reply.data[0].servicesAttachable.groups.filter(({ category }: any) => category !== "seat");
      app.offers(reply);
      const { isOpen, extras } = await app.extras();
      expect([isOpen, extras.filter(({ category }: any) => category === "seat").length, extras.filter(({ category }: any) => category === "bag").length]).toEqual([true, 0, 2]);
      reply.data[0].servicesAttachable = { groups: [], notSupported: ["seat"] };
      expect(await app.extras()).toMatchObject({ extras: [] });
    });
  });

  it("are not listed or sold while that is switched off, but can be taken off", async () => {
    const app = await start();
    await app.change(app.wanted);
    await app.payAgain();
    await allow(false);
    expect(await app.extras()).toMatchObject({ isOpen: false, extras: [] });
    expect(await app.change(app.wanted.slice(0, 1))).toEqual({ status: 409, code: "flight_services_unavailable" });
    app.supplier.reply(attach, held(4, 119.36, []));
    expect(await app.change([])).toEqual({ status: 200, code: null });
  });

  it("can be skipped", async () => {
    const app = await start();
    app.pays(2);
    expect((await app.send("POST", `${app.oldPage}/complete`)).body.status).toBe("pending");
    expect([app.supplier.count(attach), app.supplier.last(book).body.payment.transactionId]).toEqual([0, "transaction-2"]);
  });

  it("cost what the supplier says now, and the customer sees that before anybody can pay", async () => {
    const app = await start();
    app.offers(offered((services) => { for (const service of services) service.pricing.display.amount += 10; }));
    const dearer = JSON.parse(recording("flight-services"));
    dearer.data[0].price = 302.24;
    for (const service of dearer.data[0].booking.bookedServices) service.pricing.display.amount = 91.44;
    app.supplier.reply(attach, dearer);
    await app.change(app.wanted);
    const { currentRevision, status } = await app.get(app.checkout);
    expect([status, currentRevision.total, currentRevision.components[0].extras.map(({ amount }: any) => amount)]).toEqual(["AwaitingAcceptance", 302.24, [91.44, 91.44]]);
  });

  it.each<[string, (services: any[]) => void]>([
    ["has gone", (services) => { services.find(({ category }) => category === "baggage").serviceId = null; }],
    ["has no price any more", (services) => { delete services.find(({ category }) => category === "baggage").pricing; }],
    ["is in another currency", (services) => { services.find(({ category }) => category === "baggage").pricing.display.currency = "EUR"; }],
  ])("are not sent when one %s", async (_, change) => {
    const app = await start();
    app.offers(offered(change));
    expect(await app.change(app.wanted)).toEqual({ status: 409, code: "flight_services_unavailable" });
    expect(app.supplier.count(attach)).toBe(0);
  });

  it("change nothing while the supplier cannot say what it offers", async () => {
    const app = await start();
    app.supplier.fail(look);
    expect(await app.change(app.wanted)).toEqual({ status: 502, code: "supplier_unavailable" });
    expect(await app.send("GET", `/checkouts/${app.checkout.id}/extras`)).toMatchObject({ status: 502, body: { code: "supplier_unavailable" } });
    app.pays(2);
    expect((await app.send("POST", `${app.oldPage}/complete`)).body.status).toBe("pending");
  });

  it("are sent as one whole set, and replace total, selection and payment together", async () => {
    const app = await start();
    expect(await app.change(app.wanted)).toEqual({ status: 200, code: null });
    expect(app.supplier.last(attach).body).toEqual({ selectedServices: [{ passengerIndex: 0, serviceId: "first-baggage-1st", quantity: 1 }, { passengerIndex: 0, serviceId: "first-baggage-2nd", quantity: 1 }] });
    const changed = await app.get(app.checkout);
    expect(changed).toMatchObject({ status: "AwaitingAcceptance", currentRevision: { number: 2, total: 282.24 } });
    expect(JSON.stringify(changed)).not.toMatch(/baggage-1st|pi_test3|transaction-3/);
    expect(await findHeld(database.db, app.checkout.id)).toMatchObject({ amount: 282.24, supplierTransactionId: "transaction-3", services: app.wanted.map((each) => expect.objectContaining(each)), askedServices: null });
    expect(await payments(app.checkout)).toEqual([["Failed", 119.36, "payment_replaced"]]);

    // The consent from before is for another total.
    const early = await app.send("POST", `/checkouts/${app.checkout.id}/payment-session`, paymentRequest(app.checkout));
    expect([early.status, early.body.code]).toEqual([409, "checkout_not_ready_for_payment"]);
    const page = await app.payAgain();
    expect(page).not.toBe(app.oldPage);
    const shown = await app.page(page);
    expect(shown.body).toContain("pi_test3_secret_test3");
    expect(shown.body).toContain("282.24");
    expect(shown.body).toContain("2nd additional bag prepaid · SYD – MEL");
    expect(changed.currentRevision.components[0].extras).toHaveLength(2);
    expect(Object.keys(changed.currentRevision.components[0].extras[0]).sort()).toEqual(Object.keys(schemas["CheckoutExtra"]!.properties!).sort());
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
      app.shows(recording("flight-services"));
      expect(await app.change(app.wanted)).toEqual({ status: 200, code: null });
      expect(app.supplier.count(attach)).toBe(1);
      expect(await findHeld(database.db, app.checkout.id)).toMatchObject({ amount: 282.24, supplierTransactionId: "transaction-3", services: app.wanted.map((each) => expect.objectContaining(each)) });
    });

    it("are sent once more when they were not", async () => {
      const app = await start();
      app.shows(held(2, 119.36));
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
      app.shows(null);
      expect(await app.change(app.wanted)).toEqual({ status: 502, code: "supplier_unavailable" });
      expect((await findHeld(database.db, app.checkout.id))!.askedServices).not.toBeNull();
    });

    /** Nobody knows whether the supplier has changed it. */
    const startInDoubt = async () => {
      const app = await start();
      app.supplier.fail(attach);
      app.shows(null);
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
      app.shows(recording("flight-services"));
      app.advance(5);
      await sweepCheckouts(app.services);
      expect(await app.get(app.checkout)).toMatchObject({ status: "AwaitingAcceptance", currentRevision: { total: 282.24 } });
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
      app.shows(held(2, 119.36));
      app.advance(5);
      expect((await app.send("POST", `${app.oldPage}/complete`)).body.status).toBe("pending");
      expect(app.supplier.last(book).body.payment.transactionId).toBe("transaction-2");
      expect(await cases()).toEqual([]);
    });
  });

  it.each([["nothing had changed", held(2, 119.36)], ["another change was made", recording("flight-services")]])("wait for a newer change when a slow look at an older one says that %s", async (_, answer) => {
    const app = await start();
    app.supplier.fail(attach);
    app.shows(null);
    await app.change(app.wanted);
    app.advance(5);
    const older = (await findHeld(database.db, app.checkout.id))!;
    const newer = older.askedServices!.slice(0, 1);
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
    app.shows(null);
    await app.change(app.wanted);
    app.advance(5);
    app.shows(offered());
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
    app.shows(null);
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
    app.shows(recording("flight-services"));
    app.advance(5);
    await sweepCheckouts(app.services);
    expect(await app.get(app.checkout)).toMatchObject({ status: "AwaitingAcceptance", currentRevision: { total: 282.24 } });
  });

  it("are not overwritten by a window that waited for an older change while another one chose again", async () => {
    const app = await start();
    app.supplier.fail(attach);
    app.shows(null);
    await app.change(app.wanted);
    app.advance(5);
    app.shows(offered());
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
    app.supplier.reply(attach, held(2, 282.24));
    app.shows(held(2, 282.24));
    expect(await app.change(app.wanted)).toEqual({ status: 502, code: "supplier_unavailable" });
    expect((await app.get(app.checkout)).currentRevision).toMatchObject({ number: 1, total: 119.36 });
  });

  it("are refused for someone else, twice or in a wrong number", async () => {
    const app = await start();
    const [bag] = app.wanted as [ChosenExtra];
    for (const [extras, code] of [
      [[{ ...bag, travellerId: randomUUID() }], "flight_services_invalid"], [[{ ...bag, quantity: 2 }], "flight_services_invalid"],
      [[bag, bag], "request_failed"], [[{ ...bag, quantity: 0 }], "request_failed"], [[{ ...bag, quantity: 1.5 }], "request_failed"], [[{ ...bag, extraId: "" }], "request_failed"],
    ] as const) expect(await app.change([...extras]), JSON.stringify(extras)).toEqual({ status: 400, code });
    expect(app.supplier.count(attach)).toBe(0);
  });

  it("leave stays and other suppliers alone", async () => {
    for (const [hotel, duffel] of [[true, false], [false, true]] as const) {
      const app = startJourney(database.db, { duffel });
      const checkout = await app.acceptOffer(hotel);
      await app.openPayment(checkout, { gender: "M" });
      expect(await app.send("PUT", `/checkouts/${checkout.id}/extras`, { revisionNumber: 1, extras: [] })).toMatchObject({ status: 409, body: { code: "flight_not_held" } });
      expect(await app.ok("GET", `/checkouts/${checkout.id}/extras`)).toMatchObject({ isOpen: false, extras: [] });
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
      revisionNumber: 2, acceptedTotal: 282.24, currency: "AUD", termsHash: (await app.get(app.checkout)).currentRevision.termsHash, policyVersion: "checkout-v1",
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
