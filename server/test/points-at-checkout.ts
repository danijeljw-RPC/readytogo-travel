import { randomUUID } from "node:crypto";
import { changeCase, listProblemCases } from "../src/booking/cases.ts";
import { checkBookings } from "../src/booking/checks.ts";
import { enqueueCheck } from "../src/booking/store.ts";
import { today } from "../src/coupons/coupons.ts";
import type { Db } from "../src/lib/db.ts";
import { balanceOf } from "../src/rewards/ledger.ts";
import { type JourneyCheckout, paymentRequest, startJourney } from "./journey.ts";
import { recording } from "./supplier-stub.ts";

export const prebook = "POST /v3.0/rates/prebook";
export const bookHotel = "POST /v3.0/rates/book";
export const makeVoucher = "POST /vouchers";
export const listVouchers = "GET /vouchers";

type Stub = ReturnType<typeof startJourney>["supplier"];
interface Voucher { id: number; code: string; amount: number; status: string; uses: number; startsOn: string; endsOn: string }
const errorReply = (status: number, code: number, description: string) => Response.json({ error: { code, description } }, { status });

/**
 * Nuitée as its sandbox behaved. A use counts at booking, a hold does not take one, and a full refund gives it back, so that the voucher works again.
 * A voucher that is off or used up is refused at booking, and the card payment is cancelled. One whose last day has passed is still listed as active.
 */
export class Nuitee {
  readonly vouchers: Voucher[] = [];
  private holds = new Map<string, string | null>();
  private booked = 0;
  private readonly suppliers: Stub[] = [];
  /** The voucher each booking used. */
  private readonly bookings = new Map<string, Voucher | undefined>();
  /** While it is, no voucher can be switched off. */
  isDown = false;
  beforeSwitch: (() => Promise<unknown>) | null = null;
  price = 734.81;
  find = (code: string) => this.vouchers.find((voucher) => voucher.code === code);

  connect({ supplier, services }: ReturnType<typeof startJourney>) {
    this.suppliers.push(supplier);
    for (const voucher of this.vouchers) this.switchable(supplier, voucher);
    supplier.answer(makeVoucher, async () => this.make(supplier));
    supplier.answer(listVouchers, async () => Response.json({
      vouchers: this.vouchers.map(({ id, code, status, uses, amount, startsOn, endsOn }) => (
        { id, voucher_code: code, status, remaining_uses: 1 - uses, budget_used: uses * amount, validity_start: startsOn, validity_end: endsOn })), pagination: { totalPages: 1 },
    }));
    supplier.answer("POST /v3.0/hotels/rates", async () => Response.json(JSON.parse(recording("hotel-rates").replaceAll("734.81", String(this.price)))));
    supplier.answer(prebook, async () => this.hold(supplier, services.now()));
    supplier.answer(bookHotel, async () => this.book(supplier));
  }
  make(supplier: Stub): Response {
    const { voucher_code: code, discount_value: amount, validity_start: startsOn, validity_end: endsOn } = supplier.last(makeVoucher).body;
    if (this.find(code)) return errorReply(400, 400, "voucher code already exists");
    const voucher = { id: 5000 + this.vouchers.length, code, amount, status: "active", uses: 0, startsOn, endsOn };
    this.vouchers.push(voucher);
    for (const other of this.suppliers) this.switchable(other, voucher);
    return Response.json({ voucher: { id: voucher.id } });
  }
  /** The stub knows whole paths only, so each app needs one for each voucher. */
  private switchable(supplier: Stub, { id }: Voucher) {
    const route = `PUT /vouchers/${id}/status`;
    supplier.answer(route, async () => {
      await this.beforeSwitch?.();
      if (this.isDown) throw new TypeError("connection reset");
      const voucher = this.vouchers.find((item) => item.id === id);
      if (!voucher) return errorReply(404, 404, "voucher not found");
      voucher.status = supplier.last(route).body.status;
      return Response.json({});
    });
  }
  hold(supplier: Stub, now?: Date): Response {
    const code: string | null = supplier.last(prebook).body.voucherCode ?? null;
    const voucher = code === null ? undefined : this.find(code);
    if (code !== null && voucher?.status !== "active") return errorReply(400, 4002, "voucher is not active");
    if (voucher && voucher.uses > 0) return errorReply(400, 4002, "voucher has exceeded its usage limit");
    if (voucher && now && (today(now) < voucher.startsOn || today(now) > voucher.endsOn)) return errorReply(400, 4002, "voucher is not valid today");
    const { data } = JSON.parse(recording("hotel-prebook"));
    const id = `prebook-${this.holds.size + 1}`;
    this.holds.set(id, code);
    const charged = Math.round((this.price - (voucher?.amount ?? 0)) * 100);
    supplier.paidAmount = charged;
    return Response.json({ data: { ...data, prebookId: id, transactionId: `transaction-${id}`, price: this.price, sellingPriceToUser: charged / 100, voucherTotalAmount: voucher?.amount ?? 0 } });
  }
  book(supplier: Stub): Response {
    const code = this.holds.get(supplier.last(bookHotel).body.prebookId);
    const voucher = code ? this.find(code) : undefined;
    if (code && voucher?.status !== "active") return this.refuse(supplier, 40033, "the voucher applied at prebook is no longer active");
    if (voucher && voucher.uses > 0) return this.refuse(supplier, 40036, "the voucher applied at prebook has reached its usage limit");
    if (voucher) voucher.uses++;
    const { data } = JSON.parse(recording("hotel-booking"));
    const bookingId = `hotel-booking-${++this.booked}`;
    this.bookings.set(bookingId, voucher);
    if (supplier.paymentStatus === "requires_capture") supplier.paymentStatus = "succeeded";
    const body = { data: { ...data, bookingId, clientReference: supplier.last(bookHotel).body.clientReference, price: this.price } };
    supplier.reply(`GET /v3.0/bookings/${bookingId}`, body);
    return Response.json(body);
  }
  /** The card was only authorised, and is let go. */
  private refuse(supplier: Stub, code: number, description: string): Response {
    supplier.paymentStatus = "canceled";
    return errorReply(400, code, description);
  }
  /** Only a full refund gives the use back. */
  cancelled(bookingId: string, isFull: boolean) {
    const voucher = this.bookings.get(bookingId);
    if (voucher && isFull) voucher.uses = 0;
  }
}

export interface MemberOptions { points?: number; isMember?: boolean }

export const emptyTables = `truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.coupons,
  booking.notification_outbox, booking.booking_versions, booking.operational_cases, rewards.members, rewards.point_values, rewards.redemption_settings, rewards.terms,
  rewards.programme_changes, rewards.earning_rules, rewards.earning_settings, rewards.payout_channels, rewards.looks, rewards.full_looks cascade`;

/** The programme as staff set it up, long before the journeys start. */
export const setUpProgramme = async (db: Db, { pointsPerAud = 100, smallest = 100 as number | null } = {}) => {
  const by = "'Launch', 'staff-1', '2026-12-01'";
  await db.run(`insert into rewards.terms (request_id, version, body, reason, created_by, created_at) values (gen_random_uuid(), 1, 'Terms', ${by})`);
  await db.run(`insert into rewards.point_values (request_id, points_per_aud, reason, created_by, created_at) values (gen_random_uuid(), $1, ${by})`, [pointsPerAud]);
  await db.run(`insert into rewards.programme_changes (request_id, is_running, reason, created_by, created_at) values (gen_random_uuid(), true, ${by})`);
  if (smallest !== null) await db.run(`insert into rewards.redemption_settings (request_id, minimum_points, reason, created_by, created_at) values (gen_random_uuid(), $1, ${by})`, [smallest]);
};

export const customerIdOf = async (db: Db, subject: string): Promise<string> =>
  (await db.one<{ id: string }>("select id from consumer.customers where subject = $1", [subject]))!.id;

export const givePoints = (db: Db, customerId: string, points: number) => db.run(
  `insert into rewards.entries (customer_id, number, kind, available, pending, reserved, reason, actor_subject, dedupe_key, created_at)
   values ($1, (select coalesce(max(number), 0) + 1 from rewards.entries where customer_id = $1), 'Adjusted', $2, 0, 0, 'Given', 'staff-1', $3, '2026-12-02')`, [customerId, points, randomUUID()]);

export const joinProgramme = async (db: Db, customerId: string) => {
  await db.run("insert into rewards.members (customer_id, created_at) values ($1, '2026-12-01') on conflict do nothing", [customerId]);
  await db.run("insert into rewards.membership_events (customer_id, action, terms_version, created_at) values ($1, 'Joined', 1, '2026-12-01')", [customerId]);
};

/** A member with points and one accepted hotel. */
export const startMember = async (db: Db, nuitee: Nuitee, { points = 5000, isMember = true }: MemberOptions = {}, options: Parameters<typeof startJourney>[1] = {}) => {
  const app = startJourney(db, options);
  nuitee.connect(app);
  await app.ok("PUT", "/me", { preferredLocale: "en-AU", adultConfirmed: true });
  const customerId = await customerIdOf(db, app.subject);
  if (isMember) await joinProgramme(db, customerId);
  if (isMember && points !== 0) await givePoints(db, customerId, points);
  const checkout = await app.acceptOffer(true);
  return { app, checkout, customerId, ...actionsOf(db, app, checkout, customerId) };
};
export type Member = Awaited<ReturnType<typeof startMember>>;

export const actionsOf = (db: Db, app: ReturnType<typeof startJourney>, checkout: JourneyCheckout, customerId: string) => ({
  choose: (points: unknown, key?: string) => app.send("PUT", `/checkouts/${checkout.id}/points`, { points }, key),
  look: () => app.ok("GET", `/checkouts/${checkout.id}/points`),
  accept: async () => app.accept(await app.get(checkout)),
  pay: (key?: string) => app.send("POST", `/checkouts/${checkout.id}/payment-session`, paymentRequest(checkout), key),
  balance: () => balanceOf(db, customerId),
  redemptions: () => db.query<Record<string, any>>("select * from rewards.redemptions where checkout_session_id = $1 order by created_at, id", [checkout.id]),
  /** What the ledger did, without the points given at the start. */
  moved: async () => (await db.query<{ kind: string; available: number; reserved: number }>(
    "select kind, available, reserved from rewards.entries where customer_id = $1 and redemption_id is not null order by number", [customerId])).map(({ kind, available, reserved }) => [kind, available, reserved]),
});
export const codeOf = ({ status, body }: { status: number; body: any }) => [status, body.code];

/** A member whose payment for a hotel is open, with points held for it. */
export const openWithPoints = async (db: Db, nuitee: Nuitee, points = 2000, options: MemberOptions = {}, journey: Parameters<typeof startJourney>[1] = {}) => {
  const member = await startMember(db, nuitee, options, journey);
  const chosen = await member.choose(points);
  if (chosen.status !== 200) throw new Error(JSON.stringify(chosen.body));
  await member.accept();
  const { status, body } = await member.pay();
  if (status !== 200) throw new Error(JSON.stringify(body));
  const page = new URL(body.paymentSession.paymentUrl).pathname;
  const { componentId } = member.checkout;
  return {
    ...member, page, complete: () => member.app.ok("POST", `${page}/complete`),
    redemptionId: (await member.redemptions()).at(-1)!.id as string,
    /** What the supplier says when its booking is looked at again. */
    check: async (say: object) => {
      const { reference } = (await db.one<{ reference: string }>("select provider_booking_reference as reference from booking.component_bookings where id = $1", [componentId]))!;
      const { data } = JSON.parse(recording("hotel-booking"));
      member.app.supplier.reply(`GET /v3.0/bookings/${reference}`, { data: { ...data, bookingId: reference, ...say } });
      await enqueueCheck(db, { id: componentId, product: "Hotel" }, "Test", "test", member.app.services.now());
      await checkBookings(member.app.services);
    },
    /** Staff close whatever case there is, without an outcome. */
    closeCases: async () => {
      for (const { id } of await listProblemCases(db, { checkoutId: member.checkout.id })) await changeCase(db, member.app.services.now(), id, "staff-1", { action: "resolve", note: "Closed" });
    },
  };
};
export type OpenMember = Awaited<ReturnType<typeof openWithPoints>>;

/** Paid, and the answer to the booking was lost. */
export const loseAnswer = async (member: OpenMember) => {
  member.app.supplier.fail(bookHotel);
  member.app.supplier.reply("GET /v3.0/bookings", { data: [] });
  await member.complete();
  return member;
};
/** Nobody has found the booking for as long as it is looked for, and staff have closed its case without an outcome. */
export const giveUp = async (member: OpenMember) => {
  await loseAnswer(member);
  member.app.advance(12 * 60 + 1);
  await member.closeCases();
  return member;
};
/** Booked, and then cancelled by the hotel, which does not say what it gives back. Staff have closed the case about that. */
export const cancelByHotel = async (member: OpenMember) => {
  await member.complete();
  await member.check({ status: "CANCELLED" });
  await member.closeCases();
  return member;
};
