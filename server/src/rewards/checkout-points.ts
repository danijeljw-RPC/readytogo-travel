import { type Checkout, type CheckoutOffer, currentRevision, isOpenToChange, offersOf, type PointsDiscount } from "../booking/checkout.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { toCents } from "../lib/money.ts";
import { parseBinding } from "../search/offers.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import { addPoints, wholePoints } from "./exact.ts";
import { balanceOf } from "./ledger.ts";
import { joinedAtOf } from "./members.ts";
import { audFor } from "./points.ts";
import { smallestUseAt } from "./redemption-settings.ts";
import { valueAt } from "./settings.ts";

// Which points a customer may use at checkout. Choosing holds nothing: that is for the payment.

export type PointsServices = Pick<Services, "db" | "now" | "rewardsEnabled" | "pointsAtCheckoutEnabled">;
export const arePointsUsable = ({ rewardsEnabled, pointsAtCheckoutEnabled }: Pick<Services, "rewardsEnabled" | "pointsAtCheckoutEnabled">): boolean =>
  rewardsEnabled && pointsAtCheckoutEnabled;

export type PointsRefusal =
  | "points_off" | "points_not_a_member" | "points_change_not_allowed" | "points_not_for_this_booking" | "points_with_coupon" | "points_invalid"
  | "points_too_few" | "points_too_many" | "points_exceed_price" | "points_not_whole_cents";
export type PointsCheck = { ok: true; discount: PointsDiscount } | { ok: false; code: PointsRefusal };
const refused = (code: PointsRefusal) => ({ ok: false, code }) as const;

/** The least a customer may be left to pay: AUD 1.00. */
const smallestPaymentCents = 100;

interface Limits { minimum: number; available: number; pointsPerAud: number; mostCents: number; step: number; smallest: number; largest: number }

/** Points that this checkout holds for a payment still to open are its own, so they do not count against it. */
const ownHeld = async (db: Db, checkoutId: string): Promise<number> => (await db.one<{ points: number }>(
  "select points from rewards.redemptions where checkout_session_id = $1 and status in ('Held', 'Returning') and taken_at is null", [checkoutId]))?.points ?? 0;

const greatestCommonDivisor = (a: number, b: number): number => (b === 0 ? a : greatestCommonDivisor(b, a % b));

/** Every rule about who may use points, on which price and how many. `keptValue` is the value of a point that was fixed with an earlier choice. */
async function limitsOf(
  services: PointsServices, checkout: Checkout, offers: readonly CheckoutOffer[], keptValue: number | null = null,
): Promise<{ ok: true; limits: Limits } | { ok: false; code: PointsRefusal }> {
  const { db, now } = services;
  const at = now();
  const pointsPerAud = keptValue ?? await valueAt(db, at);
  const minimum = await smallestUseAt(db, at);
  if (!arePointsUsable(services) || pointsPerAud === null || minimum === null) return refused("points_off");
  if (await joinedAtOf(db, checkout.customerId) === null) return refused("points_not_a_member");
  if (currentRevision(checkout).couponId !== null) return refused("points_with_coupon");
  const [offer] = offers;
  if (!offer || offers.length !== 1 || offer.product !== "Hotel" || parseBinding(offer.providerBinding)?.provider !== LITEAPI || offer.currency !== "AUD") {
    return refused("points_not_for_this_booking");
  }
  const { available: balance } = await balanceOf(db, checkout.customerId);
  const available = Math.max(wholePoints(addPoints(balance, await ownHeld(db, checkout.id))), 0);
  const mostCents = toCents(offer.minimumTotal) - smallestPaymentCents;
  // Only every so many points are worth whole cents.
  const step = pointsPerAud / greatestCommonDivisor(pointsPerAud, 100);
  const fitting = mostCents <= 0 ? 0 : Number(BigInt(mostCents) * BigInt(pointsPerAud) / 100n);
  return { ok: true, limits: {
    minimum, available, pointsPerAud, mostCents, step, smallest: Math.ceil(minimum / step) * step, largest: Math.floor(Math.min(available, fitting) / step) * step,
  } };
}

/** What choosing this many points would take off the price as it stands. */
export async function checkPoints(services: PointsServices, checkout: Checkout, points: number): Promise<PointsCheck> {
  if (!(points >= 1)) return refused("points_invalid");
  const found = await limitsOf(services, checkout, offersOf(currentRevision(checkout)));
  if (!found.ok) return found;
  const { minimum, available, pointsPerAud, mostCents, step } = found.limits;
  if (points < minimum) return refused("points_too_few");
  if (points > available) return refused("points_too_many");
  const amount = audFor(points, pointsPerAud);
  if (toCents(amount) > mostCents) return refused("points_exceed_price");
  if (points % step !== 0) return refused("points_not_whole_cents");
  return { ok: true, discount: { points, pointsPerAud, amount } };
}

/** The points a customer chose, on these offers: as many as still fit, at the value they were chosen with. Null when none do any more. */
export async function pointsFitting(services: PointsServices, checkout: Checkout, offers: readonly CheckoutOffer[]): Promise<PointsDiscount | null> {
  const { points: chosen, pointsPerAud } = currentRevision(checkout);
  if (chosen === null || pointsPerAud === null) return null;
  const found = await limitsOf(services, checkout, offers, pointsPerAud);
  if (!found.ok) return null;
  const points = Math.min(chosen, found.limits.largest);
  return points < found.limits.smallest ? null : { points, pointsPerAud, amount: audFor(points, pointsPerAud) };
}

/** What the app shows before a choice. Any multiple of `step` from `smallest` to `largest` can be chosen, unless there is a reason why none can. */
export interface PointsOptions {
  canUse: boolean; reasonCode: PointsRefusal | null;
  /** Whole points that are available, and their value in AUD today. */
  balance: number; value: number | null; pointsPerAud: number | null;
  smallest: number | null; largest: number | null; step: number | null;
}
export async function pointsOptions(services: PointsServices, checkout: Checkout): Promise<PointsOptions> {
  const { db, now } = services;
  const { available } = await balanceOf(db, checkout.customerId);
  const pointsPerAud = await valueAt(db, now());
  const found = isOpenToChange(checkout) ? await limitsOf(services, checkout, offersOf(currentRevision(checkout))) : refused("points_change_not_allowed");
  const balance = found.ok ? found.limits.available : Math.max(wholePoints(available), 0);
  const known = { balance, value: pointsPerAud === null ? null : audFor(balance, pointsPerAud), pointsPerAud };
  const none = (reasonCode: PointsRefusal): PointsOptions => ({ canUse: false, reasonCode, ...known, smallest: null, largest: null, step: null });
  if (!found.ok) return none(found.code);
  const { smallest, largest, step } = found.limits;
  return largest < smallest ? none("points_too_few") : { canUse: true, reasonCode: null, ...known, smallest, largest, step };
}
