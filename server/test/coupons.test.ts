import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Coupon, couponEvents, type CouponInput, type CouponResult, couponsFor, findCoupon, findCoupons, issueCoupon, reconcileCoupon, setCouponStatus,
} from "../src/coupons/coupons.ts";
import { type Benefit, discountOn } from "../src/coupons/discount.ts";
import type { Services } from "../src/lib/api.ts";
import { sweepRetention } from "../src/retention/sweep.ts";
import { SupplierError } from "../src/suppliers/http.ts";
import { connectSuppliers } from "../src/suppliers/index.ts";
import { createLiteApiClient } from "../src/suppliers/liteapi.ts";
import { createVoucher, findVoucher, setVoucherStatus, type VoucherInput } from "../src/suppliers/vouchers.ts";
import { closeTicket, createTicket } from "../src/support/tickets.ts";
import { MemoryFiles } from "./files.ts";
import { testServices, useDatabase } from "./harness.ts";
import { SupplierStub } from "./supplier-stub.ts";

const fixed: Benefit = { kind: "fixed_amount", value: 20 };
const percentage: Benefit = { kind: "percentage", value: 12.5, maximum: 50 };
const voucher: VoucherInput = {
  code: "RTGT-ABCDE23456", benefit: fixed, currency: "AUD", minimumSpend: 100, startsOn: "2027-01-01", endsOn: "2027-06-30",
  usageLimit: 2, budget: 40, terms: "One per stay.",
};
const body = {
  voucher_code: "RTGT-ABCDE23456", discount_type: "fixed_amount", discount_value: 20, minimum_spend: 100, maximum_discount_amount: 20,
  currency: "AUD", validity_start: "2026-12-31", validity_end: "2027-07-01", usages_limit: 2, budget: 40, status: "active",
  description: "RTGT coupon", terms_and_conditions: "One per stay.",
};

const setUp = () => {
  const stub = new SupplierStub();
  return { stub, client: createLiteApiClient(stub.fetch, "sand_test") };
};
const listed = (id: number, code: string) => ({ id, voucher_code: code, status: "active", remaining_uses: 1, budget_used: 12.5 });
const page = (number: number, totalPages: number, ...vouchers: unknown[]) =>
  ({ vouchers, pagination: { page: number, limit: 100, total: vouchers.length, totalPages } });
const incomplete = { kind: "Unavailable", status: 200, supplierCode: "incomplete_response" };

describe("coupon discount", () => {
  it.each([
    [740.15, fixed, 20],
    [740.15, { kind: "percentage", value: 10, maximum: 15 }, 15],
    // Exactly 74.015, so the half cent goes up.
    [740.15, { kind: "percentage", value: 10, maximum: 1000 }, 74.02],
    [0.05, { kind: "percentage", value: 10, maximum: 1 }, 0.01],
    [100.04, { kind: "percentage", value: 12.5, maximum: 1000 }, 12.51],
    // Nuitée keeps two decimals, so 12.3456 is 12.35 there.
    [1000, { kind: "percentage", value: 12.3456, maximum: 1000 }, 123.5],
    [5, { kind: "percentage", value: 0.7, maximum: 1000 }, 0.04],
  ] satisfies [number, Benefit, number][])("takes %s with %j off as %s", (price, benefit, discount) => {
    expect(discountOn(price, benefit)).toBe(discount);
  });
});

describe("Nuitée vouchers", () => {
  it.each([
    [fixed, body],
    [percentage, { ...body, discount_type: "percentage", discount_value: 12.5, maximum_discount_amount: 50 }],
  ])("creates a voucher for %j", async (benefit, expected) => {
    const { stub, client } = setUp();
    stub.reply("POST /vouchers", { voucher: listed(115904, voucher.code) });
    expect(await createVoucher(client, { ...voucher, benefit })).toBe(115904);
    const call = stub.last("POST /vouchers");
    expect(call.url).toBe("https://da.liteapi.travel/vouchers");
    expect(call.headers.get("x-api-key")).toBe("sand_test");
    expect(call.body).toStrictEqual(expected);
  });

  it("leaves out a budget that is not set", async () => {
    const { stub, client } = setUp();
    stub.reply("POST /vouchers", { voucher: listed(1, voucher.code) });
    await createVoucher(client, { ...voucher, budget: null });
    expect(stub.last("POST /vouchers").body).not.toHaveProperty("budget");
  });

  it("will not send a percentage that Nuitée would round", async () => {
    const { stub, client } = setUp();
    stub.reply("POST /vouchers", { voucher: listed(1, voucher.code) });
    const failure = await createVoucher(client, { ...voucher, benefit: { kind: "percentage", value: 12.345, maximum: 50 } })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(SupplierError);
    expect(stub.calls).toHaveLength(0);
  });

  it("does not know the outcome when the reply has no id", async () => {
    const { stub, client } = setUp();
    stub.reply("POST /vouchers", { voucher: { voucher_code: voucher.code } });
    await expect(createVoucher(client, voucher)).rejects.toMatchObject(incomplete);
  });

  it("reports a refusal as rejected", async () => {
    const { stub, client } = setUp();
    stub.reply("POST /vouchers", { message: "Voucher code already exists" }, 400);
    const failure = await createVoucher(client, voucher).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SupplierError);
    expect(failure).toMatchObject({ kind: "Rejected", status: 400, supplierDescription: "Voucher code already exists" });
  });

  it("pages until it finds the code, whatever its letter case", async () => {
    const { stub, client } = setUp();
    stub.reply("GET /vouchers?page=1&limit=100", page(1, 3, listed(1, "OTHER")));
    stub.reply("GET /vouchers?page=2&limit=100", page(2, 3, listed(2, "rtgt-abcde23456")));
    expect(await findVoucher(client, voucher.code)).toEqual({ id: 2, status: "active", remainingUses: 1, budgetUsed: 12.5 });
    expect(stub.calls.map((call) => call.url)).toEqual([
      "https://da.liteapi.travel/vouchers?page=1&limit=100", "https://da.liteapi.travel/vouchers?page=2&limit=100",
    ]);
  });

  it.each([0, 2])("finds nothing after %s pages", async (totalPages) => {
    const { stub, client } = setUp();
    stub.reply("GET /vouchers", page(1, totalPages));
    expect(await findVoucher(client, voucher.code)).toBeNull();
    expect(stub.calls).toHaveLength(Math.max(1, totalPages));
  });

  // "Not there" lets a voucher be created again, so an unreadable list must not say it.
  it.each([
    {}, { vouchers: [] }, { pagination: { totalPages: 0 } }, page(1, 1, { voucher_code: voucher.code }),
  ])("does not call a voucher absent after the reply %j", async (reply) => {
    const { stub, client } = setUp();
    stub.reply("GET /vouchers", reply);
    await expect(findVoucher(client, voucher.code)).rejects.toMatchObject(incomplete);
  });

  it.each([{ id: 3 }, { id: 3, voucher_code: "" }])("does not call a voucher absent when a page lists %j", async (entry) => {
    const { stub, client } = setUp();
    stub.reply("GET /vouchers?page=1&limit=100", page(1, 2, entry));
    stub.reply("GET /vouchers?page=2&limit=100", page(2, 2, listed(4, "OTHER")));
    await expect(findVoucher(client, voucher.code)).rejects.toMatchObject(incomplete);
  });

  it.each(["status", "remaining_uses", "budget_used"])("does not guess a missing %s", async (field) => {
    const { stub, client } = setUp();
    stub.reply("GET /vouchers", page(1, 1, { ...listed(5, voucher.code), [field]: undefined }));
    await expect(findVoucher(client, voucher.code)).rejects.toMatchObject(incomplete);
  });

  it("sets a voucher's status", async () => {
    const { stub, client } = setUp();
    stub.reply("PUT /vouchers/115904/status", {});
    await setVoucherStatus(client, 115904, "inactive");
    const call = stub.last("PUT /vouchers/115904/status");
    expect(call.url).toBe("https://da.liteapi.travel/vouchers/115904/status");
    expect(call.body).toEqual({ status: "inactive" });
  });
});

describe("coupons", () => {
  const database = useDatabase();
  // Half past midnight on 1 January in Sydney, still 31 December in UTC.
  const start = new Date("2026-12-31T13:30:00Z");
  const create = "POST /vouchers";
  const list = "GET /vouchers";
  const status = "PUT /vouchers/115904/status";
  const refused = { message: "Voucher code already exists" };
  let stub: SupplierStub;
  let now: Date;
  let customerId: string;

  const services = (change: Partial<Services> = {}): Services =>
    ({ ...testServices(database.db), now: () => now, suppliers: stub.suppliers(), ...change });
  const pass = (minutes: number) => { now = new Date(now.getTime() + minutes * 60_000); };
  const input = (change: Partial<CouponInput> = {}): CouponInput => ({
    customerId, benefit: fixed, minimumSpend: 100, startsOn: "2027-01-01", endsOn: "2027-06-30", usageLimit: 2, budget: 40,
    reason: "Late check-in", terms: "One per stay.", checkoutId: null, supportTicketId: null, ...change,
  });
  const taken = (result: CouponResult): Coupon => {
    expect(result).toMatchObject({ ok: true });
    return (result as { coupon: Coupon }).coupon;
  };
  const issue = async (change: Partial<CouponInput> = {}, requestId: string = randomUUID()) =>
    taken(await issueCoupon(services(), "staff-1", input(change), requestId));
  const unconfirmed = async () => {
    stub.fail(create);
    const coupon = await issue();
    expect(coupon.status).toBe("Unconfirmed");
    stub.calls.length = 0;
    stub.reply(create, { voucher: listed(115904, coupon.code) });
    return coupon;
  };
  const actions = async (id: string) => (await couponEvents(database.db, id)).map((event) => event.action);
  const rows = async () => (await database.db.one<{ n: number }>("select count(*) as n from booking.coupons"))!.n;

  const newCustomer = async () => {
    const id = randomUUID();
    await database.db.run(
      `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
       values ($1, $2, 'Active', 'en-AU', 'AUD', $3, 'x', $3, $3)`, [id, randomUUID(), start]);
    return id;
  };
  const newCheckout = async (owner: string, updatedAt = start) => {
    const id = randomUUID();
    await database.db.run(
      `insert into booking.checkout_sessions (id, customer_id, trip_id, status, customer_locale, notification_time_zone_id, created_at, updated_at, expires_at)
       values ($1, $2, $2, 'ReadyForPayment', 'en-AU', 'Australia/Sydney', $3, $3, $3)`, [id, owner, updatedAt]);
    return id;
  };
  const newTicket = (openedAt = start, customerSubject: string | null = null) => createTicket(database.db, openedAt, {
    customerSubject, contactName: "Gale", contactEmail: "gale@example.com", category: "General", bookingReference: null, message: "Hello",
  });
  const use = async (couponId: string, state: string) => database.db.run(
    `insert into booking.coupon_uses (checkout_session_id, coupon_id, discount, status, created_at, updated_at) values ($1, $2, 20, $3, $4, $4)`,
    [await newCheckout(customerId), couponId, state, start]);

  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await database.db.run("truncate booking.coupons, booking.checkout_sessions, support.support_tickets, consumer.customers cascade");
    now = start;
    stub = new SupplierStub();
    stub.reply(create, { voucher: listed(115904, "ANY") });
    customerId = await newCustomer();
    return () => { vi.restoreAllMocks(); };
  });

  describe("issuing", () => {
    it("records the coupon and creates its voucher", async () => {
      const [checkoutId, supportTicketId] = [await newCheckout(customerId), await newTicket()];
      const coupon = await issue({ checkoutId, supportTicketId, reason: "  Late check-in " });
      expect(coupon).toEqual({
        ...input(), checkoutId, supportTicketId, id: expect.any(String), code: expect.stringMatching(/^RTGT-[2-9A-HJ-NP-Z]{10}$/), currency: "AUD",
        usesLeft: 2, status: "Active", supplierVoucherId: 115904, createdBy: "staff-1", createdAt: start, updatedAt: start,
      });
      expect(await findCoupon(database.db, coupon.id)).toEqual(coupon);
      expect(stub.last(create).body).toEqual({ ...body, voucher_code: coupon.code });
    });

    it("keeps a percentage with its maximum, for any customer and without a budget", async () => {
      const coupon = await issue({ customerId: null, benefit: percentage, budget: null, minimumSpend: 0 });
      expect(coupon).toMatchObject({ customerId: null, benefit: percentage, budget: null, minimumSpend: 0, status: "Active" });
    });

    it("saves the coupon before calling Nuitée", async () => {
      let seen: unknown;
      const suppliers = connectSuppliers({ liteApi: "sand_test" }, new Map(), async (url, init) => {
        seen = await database.db.query("select status from booking.coupons");
        return stub.fetch(url, init);
      });
      await issueCoupon(services({ suppliers }), "staff-1", input(), randomUUID());
      expect(seen).toEqual([{ status: "Creating" }]);
    });

    it("writes who changed what, and why", async () => {
      const coupon = await issue();
      const events = await couponEvents(database.db, coupon.id);
      expect(events).toEqual([
        { action: "Created", actor: "staff-1", reason: "Late check-in", before: null, after: expect.objectContaining({ status: "Creating", customerId, endsOn: "2027-06-30" }), createdAt: start },
        { action: "Activated", actor: "staff-1", reason: "voucher_created", before: { status: "Creating", supplierVoucherId: null }, after: { status: "Active", supplierVoucherId: 115904 }, createdAt: start },
      ]);
    });

    it("makes one voucher for a request sent twice", async () => {
      const requestId = randomUUID();
      const first = await issue({}, requestId);
      expect(await issue({}, requestId)).toEqual(first);
      expect(stub.count(create)).toBe(1);
      expect(await actions(first.id)).toEqual(["Created", "Activated"]);
    });

    it("answers a repeated request with its coupon, whatever has changed since", async () => {
      const requestId = randomUUID();
      const first = await issue({}, requestId);
      const again = async (change: Partial<Services>, value = input()) => issueCoupon(services(change), "staff-1", value, requestId);
      expect(await again({ couponsEnabled: false })).toEqual({ ok: true, coupon: first });
      expect(await again({ suppliers: connectSuppliers({}) })).toEqual({ ok: true, coupon: first });
      expect(await again({}, input({ endsOn: "2026-12-31", startsOn: "2026-12-01" }))).toEqual({ ok: true, coupon: first });
      expect(stub.count(create)).toBe(1);
    });

    it("makes one voucher for a request sent twice at once", async () => {
      const requestId = randomUUID();
      const coupons = await Promise.all([issue({}, requestId), issue({}, requestId), issue({}, requestId)]);
      expect(new Set(coupons.map((coupon) => coupon.id)).size).toBe(1);
      expect([stub.count(create), await rows()]).toEqual([1, 1]);
    });

    it("makes one voucher when the same request is saved just before", async () => {
      const requestId = randomUUID();
      let first: Coupon | undefined;
      const db: Services["db"] = {
        ...database.db,
        transaction: async (work) => {
          first ??= await issue({}, requestId);
          return database.db.transaction(work);
        },
      };
      expect(await issueCoupon(services({ db }), "staff-1", input(), requestId)).toEqual({ ok: true, coupon: first });
      expect([stub.count(create), await rows()]).toEqual([1, 1]);
    });

    it.each([
      ["a refusal", { message: "Invalid discount type" }, 400], ["refused credentials", { message: "Forbidden" }, 403],
    ])("is refused after %s", async (_, reply, code) => {
      stub.reply(create, reply, code);
      const coupon = await issue();
      expect(coupon).toMatchObject({ status: "Refused", supplierVoucherId: null });
      expect(await actions(coupon.id)).toEqual(["Created", "Refused"]);
    });

    it.each([["an error", { message: "Oops" }, 500], ["a reply without an id", { voucher: {} }, 200], ["a missing page", {}, 404]])("is unconfirmed after %s", async (_, reply, code) => {
      stub.reply(create, reply, code);
      const coupon = await issue();
      expect(coupon.status).toBe("Unconfirmed");
      expect(await actions(coupon.id)).toEqual(["Created", "Unconfirmed"]);
    });

    it("looks the code up when Nuitée already has it", async () => {
      const suppliers = connectSuppliers({ liteApi: "sand_test" }, new Map(), async (url, init) => {
        if (init.method === "POST") stub.reply(list, page(1, 1, listed(7, JSON.parse(init.body as string).voucher_code)));
        return stub.fetch(url, init);
      });
      stub.reply(create, refused, 400);
      const coupon = taken(await issueCoupon(services({ suppliers }), "staff-1", input(), randomUUID()));
      expect(coupon).toMatchObject({ status: "Active", supplierVoucherId: 7 });
      expect(stub.count(create)).toBe(1);
    });

    it("is unconfirmed when Nuitée has the code but does not list it", async () => {
      stub.reply(create, refused, 400);
      stub.reply(list, page(1, 1));
      expect((await issue()).status).toBe("Unconfirmed");
    });

    it.each<[string, Partial<CouponInput>]>([
      ["coupon_reason_required", { reason: " " }], ["coupon_reason_too_long", { reason: "x".repeat(501) }],
      ["coupon_terms_required", { terms: "" }], ["coupon_terms_too_long", { terms: "x".repeat(501) }],
      ["coupon_dates_invalid", { startsOn: "2027-02-30" }], ["coupon_dates_invalid", { endsOn: "30/06/2027" }],
      ["coupon_end_before_start", { startsOn: "2027-03-02", endsOn: "2027-03-01" }],
      ["coupon_already_ended", { startsOn: "2026-12-01", endsOn: "2026-12-31" }],
      ["coupon_value_invalid", { benefit: { kind: "fixed_amount", value: 0 } }], ["coupon_value_invalid", { benefit: { kind: "fixed_amount", value: 10.005 } }],
      ["coupon_value_invalid", { benefit: { kind: "fixed_amount", value: NaN } }],
      ["coupon_percentage_invalid", { benefit: { kind: "percentage", value: 100.01, maximum: 50 } }],
      ["coupon_percentage_invalid", { benefit: { kind: "percentage", value: 0, maximum: 50 } }],
      ["coupon_percentage_invalid", { benefit: { kind: "percentage", value: 12.345, maximum: 50 } }],
      ["coupon_maximum_invalid", { benefit: { kind: "percentage", value: 10, maximum: 0 } }],
      ["coupon_minimum_spend_invalid", { minimumSpend: -1 }], ["coupon_minimum_spend_invalid", { minimumSpend: 0.001 }],
      ["coupon_usage_limit_invalid", { usageLimit: 0 }], ["coupon_usage_limit_invalid", { usageLimit: 1.5 }], ["coupon_usage_limit_too_high", { usageLimit: 100_001 }],
      ["coupon_amount_too_high", { benefit: { kind: "fixed_amount", value: 100_000.01 } }], ["coupon_amount_too_high", { budget: 100_000.01 }],
      ["coupon_amount_too_high", { benefit: { kind: "percentage", value: 10, maximum: 100_000.01 } }], ["coupon_amount_too_high", { minimumSpend: 100_000.01 }],
      ["coupon_budget_invalid", { budget: 0 }], ["coupon_budget_invalid", { budget: Infinity }],
      ["coupon_customer_not_found", { customerId: randomUUID() }], ["coupon_customer_not_found", { customerId: "someone" }],
      ["coupon_checkout_not_found", { checkoutId: randomUUID() }], ["coupon_support_ticket_not_found", { supportTicketId: randomUUID() }],
    ])("answers %s for %j", async (code, change) => {
      expect(await issueCoupon(services(), "staff-1", input(change), randomUUID())).toEqual({ ok: false, code });
      expect([stub.calls.length, await rows()]).toEqual([0, 0]);
    });

    it("refuses a request without a proper id", async () => {
      expect(await issueCoupon(services(), "staff-1", input(), "again")).toEqual({ ok: false, code: "coupon_request_invalid" });
    });

    it("takes the largest amounts and number of uses", async () => {
      const largest = { minimumSpend: 100_000, budget: 100_000, usageLimit: 100_000 };
      expect(await issue({ ...largest, benefit: { kind: "fixed_amount", value: 100_000 } })).toMatchObject(largest);
      expect(await issue({ ...largest, benefit: { kind: "percentage", value: 100, maximum: 100_000 } })).toMatchObject(largest);
    });

    it("refuses another customer's support ticket, but takes a guest's for anyone", async () => {
      const { subject } = (await database.db.one<{ subject: string }>("select subject from consumer.customers where id = $1", [customerId]))!;
      const [own, theirs, guest] = [await newTicket(start, subject), await newTicket(start, "someone"), await newTicket()];
      const make = (supportTicketId: string, owner: string | null) => issueCoupon(services(), "staff-1", input({ supportTicketId, customerId: owner }), randomUUID());
      expect(await make(theirs, customerId)).toEqual({ ok: false, code: "coupon_support_ticket_not_the_customers" });
      for (const [ticket, owner] of [[own, customerId], [own, customerId.toUpperCase()], [guest, customerId], [guest, null]] as const) {
        expect(taken(await make(ticket, owner)).supportTicketId).toBe(ticket);
      }
      expect(await rows()).toBe(4);
    });

    it("refuses another customer's checkout, unless the coupon is for anyone", async () => {
      const checkoutId = await newCheckout(await newCustomer());
      expect(await issueCoupon(services(), "staff-1", input({ checkoutId }), randomUUID())).toEqual({ ok: false, code: "coupon_checkout_not_the_customers" });
      expect((await issue({ customerId: null, checkoutId })).checkoutId).toBe(checkoutId);
    });

    it("may start in the past and end today, in Sydney", async () => {
      expect((await issue({ startsOn: "2026-12-01", endsOn: "2027-01-01" })).status).toBe("Active");
    });
  });

  describe("reconciling", () => {
    const reconcile = (id: string, change: Partial<Services> = {}) => reconcileCoupon(services(change), "staff-2", id);

    it.each([["active", "Active", "Activated"], ["inactive", "Inactive", "Deactivated"]])("takes a voucher that Nuitée lists as %s", async (state, expected, action) => {
      const coupon = await unconfirmed();
      stub.reply(list, page(1, 1, { ...listed(9, coupon.code), status: state }));
      expect(taken(await reconcile(coupon.id))).toMatchObject({ status: expected, supplierVoucherId: 9 });
      expect(stub.count(create)).toBe(0);
      expect(await actions(coupon.id)).toEqual(["Created", "Unconfirmed", action]);
      expect((await couponEvents(database.db, coupon.id)).at(-1)).toMatchObject({ actor: "staff-2", reason: "voucher_found" });
    });

    it("creates a voucher that is not there once, with the same code", async () => {
      const coupon = await unconfirmed();
      stub.reply(list, page(1, 1));
      expect(taken(await reconcile(coupon.id))).toMatchObject({ status: "Active", code: coupon.code, supplierVoucherId: 115904 });
      expect(await reconcile(coupon.id)).toEqual({ ok: false, code: "coupon_status_conflict" });
      expect(stub.count(create)).toBe(1);
      expect(stub.last(create).body).toEqual({ ...body, voucher_code: coupon.code });
    });

    it("stays unconfirmed when the lookup fails, and can be tried again", async () => {
      const coupon = await unconfirmed();
      stub.fail(list);
      expect(taken(await reconcile(coupon.id)).status).toBe("Unconfirmed");
      expect([stub.count(create), await actions(coupon.id)]).toEqual([0, ["Created", "Unconfirmed"]]);
      stub.reply(list, page(1, 1));
      expect(taken(await reconcile(coupon.id)).status).toBe("Active");
    });

    it("lets one of two staff do it", async () => {
      const coupon = await unconfirmed();
      stub.reply(list, page(1, 1));
      let open = () => {};
      const gate = new Promise<void>((resolve) => { open = resolve; });
      let asked = () => {};
      const asking = new Promise<void>((resolve) => { asked = resolve; });
      const suppliers = connectSuppliers({ liteApi: "sand_test" }, new Map(), async (url, init) => {
        asked();
        await gate;
        return stub.fetch(url, init);
      });
      const first = reconcile(coupon.id, { suppliers });
      await Promise.race([asking, first]);
      const second = await reconcile(coupon.id);
      open();
      expect(second).toEqual({ ok: false, code: "coupon_in_progress" });
      expect(taken(await first).status).toBe("Active");
      expect(stub.count(create)).toBe(1);
    });

    it("does not create when its turn was taken over during a slow lookup", async () => {
      const coupon = await unconfirmed();
      stub.reply(list, page(1, 1));
      let isFirst = true;
      const suppliers = connectSuppliers({ liteApi: "sand_test" }, new Map(), async (url, init) => {
        if (isFirst) {
          isFirst = false;
          pass(6);
          expect(taken(await reconcile(coupon.id)).status).toBe("Active");
        }
        return stub.fetch(url, init);
      });
      expect(await reconcile(coupon.id, { suppliers })).toEqual({ ok: false, code: "coupon_changed" });
      expect(stub.count(create)).toBe(1);
      expect(await actions(coupon.id)).toEqual(["Created", "Unconfirmed", "Activated"]);
    });

    it("takes over a coupon left half made, after five minutes", async () => {
      const coupon = await issue();
      await database.db.run("update booking.coupons set status = 'Creating', supplier_voucher_id = null, claimed_at = created_at");
      stub.reply(list, page(1, 1, listed(115904, coupon.code)));
      pass(4);
      expect(await reconcile(coupon.id)).toEqual({ ok: false, code: "coupon_in_progress" });
      pass(2);
      expect(taken(await reconcile(coupon.id)).status).toBe("Active");
      expect(stub.count(create)).toBe(1);
    });

    it("creates the voucher when a crash came before the call", async () => {
      const coupon = await issue();
      await database.db.run("update booking.coupons set status = 'Creating', supplier_voucher_id = null, claimed_at = created_at");
      stub.calls.length = 0;
      stub.reply(list, page(1, 1));
      pass(6);
      expect(taken(await reconcile(coupon.id))).toMatchObject({ status: "Active", code: coupon.code, supplierVoucherId: 115904 });
      expect(stub.count(create)).toBe(1);
      expect(stub.last(create).body.voucher_code).toBe(coupon.code);
    });

    it("leaves settled and unknown coupons alone", async () => {
      const coupon = await issue();
      expect(await reconcile(coupon.id)).toEqual({ ok: false, code: "coupon_status_conflict" });
      expect(await reconcile(randomUUID())).toEqual({ ok: false, code: "coupon_not_found" });
      expect(stub.count(list)).toBe(0);
    });
  });

  describe("status", () => {
    const set = (id: string, to: "Active" | "Inactive", reason = "Sent by mistake", change: Partial<Services> = {}) =>
      setCouponStatus(services(change), "staff-2", id, to, reason);

    it("changes at Nuitée first, then here", async () => {
      const coupon = await issue();
      let seen: unknown;
      const suppliers = connectSuppliers({ liteApi: "sand_test" }, new Map(), async (url, init) => {
        seen = (await findCoupon(database.db, coupon.id))!.status;
        return stub.fetch(url, init);
      });
      stub.reply(status, {});
      pass(1);
      expect(taken(await set(coupon.id, "Inactive", " Sent by mistake ", { suppliers }))).toMatchObject({ status: "Inactive", supplierVoucherId: 115904, updatedAt: now });
      expect(seen).toBe("Active");
      expect(stub.last(status).body).toEqual({ status: "inactive" });
      expect(taken(await set(coupon.id, "Active", "It was right")).status).toBe("Active");
      expect(stub.last(status).body).toEqual({ status: "active" });
      expect((await couponEvents(database.db, coupon.id)).slice(2)).toEqual([
        { action: "Deactivated", actor: "staff-2", reason: "Sent by mistake", before: { status: "Active", supplierVoucherId: 115904 }, after: { status: "Inactive", supplierVoucherId: 115904 }, createdAt: now },
        { action: "Activated", actor: "staff-2", reason: "It was right", before: { status: "Inactive", supplierVoucherId: 115904 }, after: { status: "Active", supplierVoucherId: 115904 }, createdAt: now },
      ]);
    });

    it("changes nothing when Nuitée fails, and can be tried again", async () => {
      const coupon = await issue();
      stub.fail(status);
      expect(await set(coupon.id, "Inactive")).toEqual({ ok: false, code: "coupon_supplier_failed" });
      expect(await findCoupon(database.db, coupon.id)).toEqual(coupon);
      expect(await actions(coupon.id)).toEqual(["Created", "Activated"]);
      stub.reply(status, {});
      expect(taken(await set(coupon.id, "Inactive")).status).toBe("Inactive");
    });

    it("lets one of two simultaneous changes through", async () => {
      const coupon = await issue();
      stub.reply(status, {});
      const results = await Promise.all([set(coupon.id, "Inactive"), set(coupon.id, "Inactive")]);
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect([stub.count(status), await actions(coupon.id)]).toEqual([1, ["Created", "Activated", "Deactivated"]]);
    });

    it("deactivates a coupon whose voucher is gone, but does not reactivate it", async () => {
      const coupon = await issue();
      stub.reply(status, { message: "Voucher not found" }, 404);
      expect(await set(coupon.id, "Inactive")).toMatchObject({ ok: true, coupon: { status: "Inactive", supplierVoucherId: 115904 } });
      expect((await couponEvents(database.db, coupon.id)).at(-1)).toMatchObject({ action: "Deactivated", actor: "staff-2", reason: "Sent by mistake" });
      expect(await set(coupon.id, "Active")).toEqual({ ok: false, code: "coupon_supplier_failed" });
      expect((await findCoupon(database.db, coupon.id))!.status).toBe("Inactive");
      expect(await actions(coupon.id)).toEqual(["Created", "Activated", "Deactivated"]);
    });

    it("does not claim a change that someone else made after taking over", async () => {
      const coupon = await issue();
      stub.reply(status, {});
      let isFirst = true;
      const suppliers = connectSuppliers({ liteApi: "sand_test" }, new Map(), async (url, init) => {
        if (isFirst) {
          isFirst = false;
          pass(6);
          expect(taken(await set(coupon.id, "Inactive", "Theirs")).status).toBe("Inactive");
        }
        return stub.fetch(url, init);
      });
      expect(await set(coupon.id, "Inactive", "Mine", { suppliers })).toEqual({ ok: false, code: "coupon_changed" });
      expect(vi.mocked(console.error).mock.calls.map(([line]) => JSON.parse(line)))
        .toEqual([{ message: "coupon outcome dropped", couponId: coupon.id, outcome: "Inactive" }]);
      expect((await couponEvents(database.db, coupon.id)).map((event) => event.reason)).toEqual(["Late check-in", "voucher_created", "Theirs"]);
    });

    it("says so when the coupon changed just before", async () => {
      const coupon = await issue();
      stub.reply(status, {});
      let isFirst = true;
      const db: Services["db"] = {
        ...database.db,
        run: async (sql, values) => {
          if (isFirst) {
            isFirst = false;
            taken(await set(coupon.id, "Inactive", "Theirs"));
          }
          return database.db.run(sql, values);
        },
      };
      expect(await set(coupon.id, "Inactive", "Mine", { db })).toEqual({ ok: false, code: "coupon_changed" });
      expect(stub.count(status)).toBe(1);
    });

    it("needs a reason, a coupon and a change", async () => {
      const coupon = await issue();
      expect(await set(coupon.id, "Inactive", " ")).toEqual({ ok: false, code: "coupon_reason_required" });
      expect(await set(coupon.id, "Inactive", "x".repeat(501))).toEqual({ ok: false, code: "coupon_reason_too_long" });
      expect(await set(randomUUID(), "Inactive")).toEqual({ ok: false, code: "coupon_not_found" });
      expect(await set(coupon.id, "Active")).toEqual({ ok: false, code: "coupon_status_conflict" });
      expect(await set((await unconfirmed()).id, "Inactive")).toEqual({ ok: false, code: "coupon_status_conflict" });
      expect(stub.count(status)).toBe(0);
    });
  });

  it("can only be deactivated while coupons are off", async () => {
    const [waiting, live] = [await unconfirmed(), await issue()];
    const off = services({ couponsEnabled: false });
    stub.calls.length = 0;
    expect(await issueCoupon(off, "staff-1", input(), randomUUID())).toEqual({ ok: false, code: "coupons_off" });
    expect(await reconcileCoupon(off, "staff-1", waiting.id)).toEqual({ ok: false, code: "coupons_off" });
    expect([stub.calls.length, await rows()]).toEqual([0, 2]);
    stub.reply(status, {});
    expect(taken(await setCouponStatus(off, "staff-1", live.id, "Inactive", "Closing")).status).toBe("Inactive");
    expect(await setCouponStatus(off, "staff-1", live.id, "Active", "Opening")).toEqual({ ok: false, code: "coupons_off" });
    expect(stub.count(status)).toBe(1);
  });

  it("does nothing without a Nuitée connection", async () => {
    const [waiting, live] = [await unconfirmed(), await issue()];
    const alone = services({ suppliers: connectSuppliers({}) });
    const unavailable = { ok: false, code: "coupon_supplier_unavailable" };
    expect(await issueCoupon(alone, "staff-1", input(), randomUUID())).toEqual(unavailable);
    expect(await reconcileCoupon(alone, "staff-1", waiting.id)).toEqual(unavailable);
    expect(await setCouponStatus(alone, "staff-1", live.id, "Inactive", "Closing")).toEqual(unavailable);
    expect(await rows()).toBe(2);
    expect(await findCoupon(database.db, live.id)).toEqual(live);
  });

  describe("finding", () => {
    it("lists the newest first, by part of a code or by customer", async () => {
      const other = await newCustomer();
      const issued: Coupon[] = [];
      for (const owner of [customerId, other, customerId]) {
        issued.push(await issue({ customerId: owner }));
        pass(1);
      }
      const [first, second, third] = issued.map((coupon) => coupon.id);
      const found = async (query: string) => (await findCoupons(database.db, query)).map((coupon) => coupon.id);
      expect(await found("  ")).toEqual([third, second, first]);
      expect(await found(` ${issued[1]!.code.slice(3, 13).toLowerCase()} `)).toEqual([second]);
      expect(await found(customerId.toUpperCase())).toEqual([third, first]);
      expect(await found("%")).toEqual([]);
      expect(await findCoupon(database.db, randomUUID())).toBeUndefined();
    });

    it("lists at most 50", async () => {
      await issue();
      await database.db.run(
        `insert into booking.coupons (id, request_id, code, kind, value, currency, minimum_spend, starts_on, ends_on, usage_limit, status, reason, terms, created_by, created_at, updated_at)
         select gen_random_uuid(), gen_random_uuid(), 'RTGT-' || n, 'fixed_amount', 1, 'AUD', 0, '2027-01-01', '2027-01-02', 1, 'Refused', 'x', 'x', 's', $1, $1 from generate_series(1, 55) n`, [start]);
      expect(await findCoupons(database.db, "")).toHaveLength(50);
    });

    it("gives a customer their own coupons that work today in Sydney", async () => {
      const own = await issue({ startsOn: "2026-12-01", endsOn: "2027-01-01" });
      await issue({ customerId: null });
      await issue({ customerId: await newCustomer() });
      const later = await issue({ startsOn: "2027-01-02", endsOn: "2027-03-01" });
      const usedUp = await issue();
      await use(usedUp.id, "Reserved");
      await use(usedUp.id, "Used");
      const halfUsed = await issue();
      await use(halfUsed.id, "Used");
      await use(halfUsed.id, "Released");
      await unconfirmed();
      stub.reply(status, {});
      await setCouponStatus(services(), "staff-1", (await issue()).id, "Inactive", "Closing");
      const mine = async (at: string) => (await couponsFor(database.db, customerId, new Date(at))).map((coupon) => [coupon.id, coupon.usesLeft]);
      expect(await mine("2026-12-31T13:30:00Z")).toEqual([[own.id, 2], [halfUsed.id, 1]]);
      expect(await mine("2027-01-01T12:59:59Z")).toEqual([[own.id, 2], [halfUsed.id, 1]]);
      expect(await mine("2027-01-01T13:00:00Z")).toEqual([[later.id, 2], [halfUsed.id, 1]]);
      expect((await findCoupon(database.db, usedUp.id))!.usesLeft).toBe(0);
    });
  });

  it("keeps its customer from being deleted", async () => {
    const coupon = await issue();
    const deleted = await database.db.run("delete from consumer.customers where id = $1", [customerId]).catch((error: { code: string }) => error.code);
    expect(deleted).toBe("23001");
    expect(await findCoupon(database.db, coupon.id)).toEqual(coupon);
  });

  it("outlives the checkout and the request it was given for", async () => {
    const old = new Date("2020-01-01T00:00:00Z");
    const [checkoutId, supportTicketId] = [await newCheckout(customerId, old), await newTicket(old)];
    await closeTicket(database.db, old, supportTicketId, "agent");
    const coupon = await issue({ checkoutId, supportTicketId });
    await sweepRetention({ db: database.db, now: () => now, files: new MemoryFiles() });
    expect(await findCoupon(database.db, coupon.id)).toEqual({ ...coupon, checkoutId: null, supportTicketId: null });
  });
});
