import { type Checkout, type CheckoutOffer, currentRevision, type Discount, offersOf } from "../booking/checkout.ts";
import { isBooked } from "../booking/customer-messages.ts";
import { StaleCheckout } from "../booking/stale.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { toCents } from "../lib/money.ts";
import { parseBinding } from "../search/offers.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import { type Coupon, findCoupon, findCouponByCode, today } from "./coupons.ts";
import { discountOn } from "./discount.ts";

// Using coupons at checkout. Our own records decide; Nuitée's voucher only pays for the discount.

type CouponServices = Pick<Services, "db" | "now" | "couponsEnabled">;
export type CouponCheck = { ok: true; discount: Discount } | { ok: false; code: string };
const refused = (code: string) => ({ ok: false, code }) as const;

/** The least a customer may be left to pay: AUD 1.00. */
const smallestPaymentCents = 100;

/** Finds a coupon as people type it. Anything that cannot be a code is simply not there. */
export const findByEnteredCode = async (db: Db, entered: string): Promise<Coupon | undefined> => {
  const code = entered.trim().toUpperCase();
  return /^[A-Z0-9-]{1,40}$/.test(code) ? findCouponByCode(db, code) : undefined;
};

/**
 * Every rule about who may use a coupon, on which price and how often. The checkout's own use does not count against it.
 * Someone else's coupon answers exactly like one that does not exist.
 */
export async function checkCoupon(
  { db, now, couponsEnabled }: CouponServices, checkout: Pick<Checkout, "id" | "customerId">, offers: readonly CheckoutOffer[], coupon: Coupon | undefined,
): Promise<CouponCheck> {
  const day = today(now());
  if (!couponsEnabled || !coupon || coupon.status !== "Active" || coupon.startsOn > day
    || (coupon.customerId !== null && coupon.customerId !== checkout.customerId)) return refused("coupon_not_found");
  if (coupon.endsOn < day) return refused("coupon_expired");

  const [offer] = offers;
  if (!offer || offers.length !== 1 || offer.product !== "Hotel" || parseBinding(offer.providerBinding)?.provider !== LITEAPI
    || offer.currency !== coupon.currency) return refused("coupon_not_for_this_booking");

  const price = toCents(offer.minimumTotal);
  const amount = discountOn(offer.minimumTotal, coupon.benefit);
  const cents = toCents(amount);
  // A percentage of a tiny price can come to nothing.
  if (price < toCents(coupon.minimumSpend) || cents === 0) return refused("coupon_minimum_not_met");
  if (price - cents < smallestPaymentCents) return refused("coupon_exceeds_price");

  if (!(await isUseLeft(db, coupon, checkout.id, amount))) return refused("coupon_used_up");
  return { ok: true, discount: { couponId: coupon.id, code: coupon.code, amount } };
}

/** Whether the usage limit and the budget leave room for this checkout's discount. */
async function isUseLeft(db: Db, { id, usageLimit, budget }: Coupon, checkoutId: string, discount: number): Promise<boolean> {
  const others = (await db.one<{ uses: number; spent: number }>(
    `select count(*) as uses, coalesce(sum(discount), 0) as spent from booking.coupon_uses
      where coupon_id = $1 and checkout_session_id <> $2 and status in ('Reserved', 'Used')`, [id, checkoutId]))!;
  return others.uses < usageLimit && (budget === null || toCents(others.spent) + toCents(discount) <= toCents(budget));
}

/** Reads a coupon that nobody else can take a use of until the transaction ends. */
const lockCoupon = async (tx: Db, id: string): Promise<Coupon | undefined> => {
  // Locked by itself: a query that waited for the lock would still count the uses from before it waited.
  await tx.run("select 1 from booking.coupons where id = $1 for no key update", [id]);
  return findCoupon(tx, id);
};

/** What a checkout's coupon takes off these offers now. Null when it has none, or it no longer qualifies. */
export async function discountFor(services: CouponServices, checkout: Checkout, offers: readonly CheckoutOffer[]): Promise<Discount | null> {
  const { couponId } = currentRevision(checkout);
  if (couponId === null) return null;
  const checked = await checkCoupon(services, checkout, offers, await findCoupon(services.db, couponId));
  return checked.ok ? checked.discount : null;
}

/** A use taken before the supplier is asked, so that no two checkouts can hold the last one. */
export interface Reservation { voucherCode: string; at: Date }

/** Takes a use for the coupon a customer accepted. Null when the coupon no longer qualifies. The same checkout asking again keeps its row. */
export const reserveUse = (services: CouponServices, checkout: Checkout): Promise<Reservation | null> => services.db.transaction(async (tx) => {
  const now = services.now();
  const revision = currentRevision(checkout);
  // Always the checkout before the coupon, as when a checkout is saved.
  const isCurrent = await tx.one("select 1 from booking.checkout_sessions where id = $1 and updated_at = $2 for no key update", [checkout.id, checkout.updatedAt]);
  if (!isCurrent) throw new StaleCheckout();
  const coupon = await lockCoupon(tx, revision.couponId!);
  const checked = await checkCoupon({ ...services, db: tx }, checkout, offersOf(revision), coupon);
  if (!checked.ok) return null;
  const { at } = (await tx.one<{ at: Date }>(
    `insert into booking.coupon_uses as u (checkout_session_id, coupon_id, discount, status, created_at, updated_at)
     values ($1, $2, $3, 'Reserved', $4, $4)
     on conflict (checkout_session_id) do update set coupon_id = excluded.coupon_id, discount = excluded.discount, status = 'Reserved',
       updated_at = greatest(excluded.updated_at, u.updated_at + interval '1 millisecond')
     returning updated_at as at`, [checkout.id, revision.couponId, revision.discount, now]))!;
  return { voucherCode: coupon!.code, at };
});

/** Frees a use reserved no later than a moment, unless its payment did open. A newer attempt keeps its own. */
export const releaseUse = (db: Db, now: Date, checkoutId: string, upTo: Date): Promise<void> => db.transaction(async (tx) => {
  const isUnpaid = await tx.one(
    "select 1 from booking.checkout_sessions where id = $1 and status in ('AwaitingAcceptance', 'ReadyForPayment') for no key update", [checkoutId]);
  if (!isUnpaid) return;
  await tx.run(
    "update booking.coupon_uses set status = 'Released', updated_at = $3 where checkout_session_id = $1 and status = 'Reserved' and updated_at <= $2",
    [checkoutId, upTo, now]);
});

/** One use that cannot be freed must not stop anything else. The next sweep tries again. */
export const reportUnreleased = (checkoutId: string) => (error: unknown): void =>
  console.error(JSON.stringify({ message: "coupon use could not be released", checkoutId, error: String(error) }));

const abandonedAfterMs = 15 * 60_000;

/** Frees the uses of attempts that stopped before payment opened. */
export async function sweepUses({ db, now }: CouponServices): Promise<void> {
  const cutoff = new Date(now().getTime() - abandonedAfterMs);
  const left = await db.query<{ id: string }>(
    `select u.checkout_session_id as id from booking.coupon_uses u join booking.checkout_sessions s on s.id = u.checkout_session_id
      where u.status = 'Reserved' and u.updated_at < $1 and s.status in ('AwaitingAcceptance', 'ReadyForPayment') order by u.updated_at limit 50`, [cutoff]);
  for (const { id } of left) await releaseUse(db, now(), id, cutoff).catch(reportUnreleased(id));
}

/** Null when a use stays as it is: its outcome is unknown, or it was used and the booking has since been cancelled. */
const useStatusOf = (checkout: Checkout): "Reserved" | "Used" | "Released" | null => {
  if (currentRevision(checkout).couponId === null) return "Released";
  // A coupon is for one booking alone.
  const { status, providerBookingReference } = checkout.components[0]!;
  if (isBooked(status) || (status === "BookingPending" && providerBookingReference)) return "Used";
  if (status === "Failed" || status === "RefundRequired" || checkout.status === "Expired" || checkout.status === "Failed") return "Released";
  return checkout.status === "PaymentPending" || checkout.status === "BookingPending" ? "Reserved" : null;
};

/** Whether a checkout may be booked at the price its customer paid: it has no coupon, or still holds its use. */
export const holdsUse = async (db: Db, checkout: Checkout): Promise<boolean> => currentRevision(checkout).couponId === null
  || await db.one("select 1 from booking.coupon_uses where checkout_session_id = $1 and status <> 'Released'", [checkout.id]) !== undefined;

/** Called with every save of a checkout: its use follows its booking. One that was released is only taken back while there is one left. */
export async function followBooking(db: Db, checkout: Checkout): Promise<void> {
  if (checkout.revisions.every(({ couponId }) => couponId === null)) return;
  const status = useStatusOf(checkout);
  if (!status) return;
  // Saving has locked the checkout, so its use cannot change meanwhile.
  const use = await db.one<{ status: string; couponId: string; discount: number }>(
    `select status, coupon_id as "couponId", discount from booking.coupon_uses where checkout_session_id = $1`, [checkout.id]);
  if (!use || use.status === status) return;
  if (use.status === "Released" && !(await isUseLeft(db, (await lockCoupon(db, use.couponId))!, checkout.id, use.discount))) return;
  await db.run("update booking.coupon_uses set status = $2, updated_at = $3 where checkout_session_id = $1", [checkout.id, status, checkout.updatedAt]);
}
