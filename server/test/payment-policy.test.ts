import { beforeEach, describe, expect, it } from "vitest";
import { createLiteApiClient } from "../src/suppliers/liteapi.ts";
import { requireApprovedRead, requireCustomerFunded } from "../src/suppliers/payment-policy.ts";
import { useDatabase } from "./harness.ts";
import { startJourney } from "./journey.ts";
import { recording } from "./supplier-stub.ts";

const allows = (method: "GET" | "POST" | "PUT", path: string, body?: unknown): boolean => {
  try {
    requireCustomerFunded("LiteAPI", "x", method, path, body);
    return true;
  } catch {
    return false;
  }
};
const paid = { method: "TRANSACTION_ID", transactionId: "t1" };

describe("who pays Nuitée", () => {
  it.each(["rates/book", "flights/bookings/"])("is only the customer, in the payment form (%s)", (path) => {
    expect(allows("POST", path, { prebookId: "p1", payment: paid })).toBe(true);
    for (const method of ["ACC_CREDIT_CARD", "WALLET", "CREDIT", "CREDIT_CARD", "CREDIT_CARD_SCHEDULED", "THIRD_PARTY", "transaction_id", ""]) {
      expect(allows("POST", path, { payment: { method } }), method).toBe(false);
      expect(allows("POST", path, { payment: { method, transactionId: "t1" } }), method).toBe(false);
    }
    for (const body of [undefined, {}, [], { prebookId: "p1" }, { payment: null }, { payment: [paid] }, { payment: { ...paid, transactionId: " " } }, { payment: { ...paid, transactionId: null } },
      { payment: { ...paid, billingInfo: {} } }, { payment: paid, fallbackPayment: { method: "WALLET" } }, { payment: paid, addons: [{ value: { creditLine: true } }] }]) {
      expect(allows("POST", path, body), JSON.stringify(body)).toBe(false);
    }
  });

  it.each(["rates/prebook", "flights/prebooks"])("is settled before anything is held (%s)", (path) => {
    expect(allows("POST", path, { offerId: "o1", usePaymentSdk: true, voucherCode: "v" })).toBe(true);
    for (const body of [undefined, {}, { offerId: "o1" }, { usePaymentSdk: false }, { usePaymentSdk: "true" }, { usePaymentSdk: true, priceProtection: true }, { usePaymentSdk: true, payment: paid }]) {
      expect(allows("POST", path, body), JSON.stringify(body)).toBe(false);
    }
  });

  it("reads nothing that may cost us money for each request, unless it was approved", () => {
    const reads = (path: string) => () => requireApprovedRead("LiteAPI", "x", path);
    for (const path of ["addons/esimply/packages/ES", "data/places?textQuery=x", "data/hotel?hotelId=lp1", "data/reviews?hotelId=lp1", "data/hotels?hotelIds=lp1", "data/flights/airports/?q=syd", "data/flights/airports/iatas/SYD", "flights/bookings/b1", "flights/prebooks/p1", "flights/bookings/b1/cancellations"]) expect(reads(path), path).not.toThrow();
    for (const path of ["addons/esimply/packages/ES?x=1", "addons/uber", "price-index/city?cityCode=MEL", "data/price-index/hotels", "data/hotels/semantic-search?query=x", "data/hotel/ask?query=x", "data/hotels?aiSearch=x", "flights/bookings/b1/extra-charges", ""]) expect(reads(path), path).toThrow();
  });

  it("refuses every address that it does not know, and lets everything be read", () => {
    // Replacing a booking is billed to us.
    expect(allows("POST", "rates/rebook", { prebookId: "p1", existingBookingId: "b1", payment: { method: "NONE" } })).toBe(false);
    expect(allows("POST", "bookings/b1/alternative-prebooks", { checkin: "2027-02-12", checkout: "2027-02-15" })).toBe(false);
    for (const [method, path] of [["PUT", "bookings/b1/amend"], ["POST", "flights/bookings/b1/services"], ["POST", "flights/bookings/b1/extra-charges/precharge"], ["POST", "addons"], ["POST", "rates/book?x=1"], ["PUT", "bookings/"], ["POST", "bookings/b1"]] as const) {
      expect(allows(method, path), path).toBe(false);
      expect(allows(method, path, { payment: paid }), path).toBe(false);
    }
    expect(allows("PUT", "bookings/b1")).toBe(true);
    expect(allows("PUT", "bookings/b1", { refund: 1 })).toBe(false);
    expect(allows("POST", "flights/bookings/b1/cancellations", {})).toBe(true);
    expect(allows("GET", "bookings/b1/anything")).toBe(true);
  });

  it("is checked on every request on its way out", async () => {
    let sent = 0;
    const client = createLiteApiClient(async () => { sent += 1; return Response.json({}); }, "sand_test");
    for (const attempt of [() => client.postBooking("rates/book", { payment: { method: "WALLET" } }, "x"), () => client.postData("flights/bookings/", { payment: { method: "CREDIT" } }, "x"), () => client.putBooking("bookings/b1/amend", "x")]) {
      await expect(attempt()).rejects.toMatchObject({ kind: "Rejected", status: null, supplierCode: "payment_not_allowed" });
    }
    expect(sent).toBe(0);
  });
});

describe("a payment that fails or is in doubt", () => {
  const database = useDatabase();
  beforeEach(() => database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records cascade"));

  it("never moves to another way to pay or another supplier", async () => {
    const app = startJourney(database.db, { duffel: false });
    const page = await app.openPayment(await app.acceptOffer(false));
    app.supplier.fail("POST /v3.0/flights/bookings/");
    await app.send("POST", `${page}/complete`);
    app.supplier.reply("POST /v3.0/flights/bookings/", recording("flight-booking"));
    await app.send("POST", `${page}/complete`);
    const sent = app.supplier.calls.filter(({ route }) => route === "POST /v3.0/flights/bookings/");
    expect(sent.length).toBeGreaterThan(1);
    for (const { body } of sent) expect(body.payment).toEqual({ method: "TRANSACTION_ID", transactionId: sent[0]!.body.payment.transactionId });
    expect(app.supplier.calls.filter(({ route }) => route.includes("/air/"))).toEqual([]);
  });

  it("books nothing when a hold has no payment of the customer", async () => {
    const app = startJourney(database.db);
    const checkout = await app.acceptOffer(true);
    const page = await app.openPayment(checkout);
    await database.db.run("update booking.supplier_prebooks set supplier_transaction_id = null");
    await app.send("POST", `${page}/complete`);
    expect(app.supplier.count("POST /v3.0/rates/book")).toBe(0);
    expect((await app.get(checkout)).status).not.toBe("Completed");
  });
});
