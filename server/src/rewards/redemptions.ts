import { randomBytes } from "node:crypto";
import { readCancellation } from "../booking/cancellations.ts";
import { changeCase, openCase } from "../booking/cases.ts";
import { chargedFor, type Checkout, type ComponentStatus, currentRevision, offersOf, type Refund, refundOf } from "../booking/checkout.ts";
import { isBooked, isStopped } from "../booking/customer-messages.ts";
import { detailRetentionMs, paymentWindowMs } from "../booking/prebooks.ts";
import { StaleCheckout } from "../booking/stale.ts";
import { logSupplierFailure } from "../booking/suppliers.ts";
import { codeAlphabet, today } from "../coupons/coupons.ts";
import type { Services } from "../lib/api.ts";
import { causeOf, type Db } from "../lib/db.ts";
import { uuidv7 } from "../lib/ids.ts";
import { toCents } from "../lib/money.ts";
import { SupplierError } from "../suppliers/http.ts";
import type { LiteApiClient } from "../suppliers/liteapi.ts";
import { createVoucher, findVoucher, setVoucherStatus } from "../suppliers/vouchers.ts";
import { type PointsServices, pointsFitting } from "./checkout-points.ts";
import { addPoints } from "./exact.ts";
import { addEntry } from "./ledger.ts";
import { isClosed, lockMember } from "./members.ts";
import { lockActive } from "./payouts.ts";

// Points that pay for part of a booking. Nuitée takes the amount off its price for a voucher that is made for this one use and shown to nobody.
// Points only go back once that voucher is known to be off, gone or never made. Every change locks the member, then the checkout, then the redemption.

export type RedemptionServices = PointsServices & Pick<Services, "suppliers">;
export type Status = "Held" | "Taken" | "Returning" | "Returned";
export interface Redemption {
  id: string; customerId: string; checkoutId: string; componentId: string; revision: number; status: Status;
  points: number; amount: number;
  /** Never shown to customers, and never logged. */
  voucherCode: string;
  supplierVoucherId: number | null; voucherAskedAt: Date | null;
  /** Known to be off, gone or never made since then. */
  voucherOffAt: Date | null; attemptedAt: Date; takenAt: Date | null; pointsBack: number | null;
}
const columns = `d.id, d.customer_id as "customerId", d.checkout_session_id as "checkoutId", d.component_booking_id as "componentId", d.revision, d.status, d.points, d.amount,
  d.voucher_code as "voucherCode", d.supplier_voucher_id as "supplierVoucherId", d.voucher_asked_at as "voucherAskedAt", d.voucher_off_at as "voucherOffAt", d.attempted_at as "attemptedAt", d.taken_at as "takenAt", d.points_back as "pointsBack"`;
const find = (db: Db, id: string) => db.one<Redemption>(`select ${columns} from rewards.redemptions d where d.id = $1`, [id]);
/** The one that is not over. The caller has locked the member. */
export const lockOpen = (tx: Db, checkoutId: string) => tx.one<Redemption>(
  `select ${columns} from rewards.redemptions d where d.checkout_session_id = $1 and d.status <> 'Returned' for no key update`, [checkoutId]);

const newCode = (): string => `RTGP-${Array.from(randomBytes(10), (byte) => codeAlphabet[byte % codeAlphabet.length]).join("")}`;
const entryOf = ({ id, customerId, componentId }: Redemption, step: string, at: Date) =>
  ({ customerId, redemptionId: id, componentBookingId: componentId, dedupeKey: `redemption:${id}:${step}`, createdAt: at });

/** What came of holding points: they are held, or the customer has to accept another number, or older ones of this checkout have to go back first. */
export type Hold = { outcome: "Held"; redemption: Redemption } | { outcome: "Changed" } | { outcome: "Waiting"; earlier: Redemption };

/** Holds the points of the price a customer accepted. Asking again for the same price goes on with what is held already. */
export const holdPoints = (services: RedemptionServices, checkout: Checkout): Promise<Hold> => services.db.transaction(async (tx) => {
  const { customerId } = checkout;
  if (!(await lockActive(tx, customerId))) throw new StaleCheckout();
  await lockMember(tx, customerId);
  const isCurrent = await tx.one("select 1 from booking.checkout_sessions where id = $1 and updated_at = $2 for no key update", [checkout.id, checkout.updatedAt]);
  if (!isCurrent) throw new StaleCheckout();
  const revision = currentRevision(checkout);
  const fitting = await pointsFitting({ ...services, db: tx }, checkout, offersOf(revision));
  if (fitting?.points !== revision.points) return { outcome: "Changed" };
  const at = services.now();
  const earlier = await lockOpen(tx, checkout.id);
  if (earlier) {
    if (earlier.status !== "Held" || earlier.revision !== revision.number) return { outcome: "Waiting", earlier };
    const { attemptedAt } = (await tx.one<{ attemptedAt: Date }>(
      `update rewards.redemptions set attempted_at = greatest($2, attempted_at + interval '1 millisecond') where id = $1 returning attempted_at as "attemptedAt"`, [earlier.id, at]))!;
    return { outcome: "Held", redemption: { ...earlier, attemptedAt } };
  }
  const id = uuidv7(at);
  await tx.run(
    `insert into rewards.redemptions (id, customer_id, checkout_session_id, component_booking_id, revision, status, points, points_per_aud, amount, voucher_code, attempted_at, created_at)
     values ($1, $2, $3, $4, $5, 'Held', $6, $7, $8, $9, $10, $10)`,
    [id, customerId, checkout.id, checkout.components[0]!.id, revision.number, revision.points, revision.pointsPerAud, revision.discount, newCode(), at]);
  const redemption = (await find(tx, id))!;
  await addEntry(tx, { ...entryOf(redemption, "reserved", at), kind: "Reserved", available: -redemption.points, reserved: redemption.points });
  return { outcome: "Held", redemption };
});

/** Nuitée answers or gives up well within this, so a voucher that cannot be found after it was never made. */
const lateVoucherMs = 5 * 60_000;
const saveVoucher = async (db: Db, id: string, supplierVoucherId: number) => {
  await db.run("update rewards.redemptions set supplier_voucher_id = $2 where id = $1 and supplier_voucher_id is null", [id, supplierVoucherId]);
};

/** Makes the voucher, or finds the one that an earlier attempt made. False when there is none to use now. */
export async function makeVoucher({ db, now, suppliers: { liteApi } }: RedemptionServices, { id, voucherCode, amount, voucherAskedAt, voucherOffAt, supplierVoucherId }: Redemption): Promise<boolean> {
  if (supplierVoucherId !== null) return true;
  if (!liteApi) return false;
  // Saved before the call, so that a voucher never exists without a record of it.
  const at = now();
  const asked = await db.one<{ askedAt: Date }>(
    `update rewards.redemptions set voucher_asked_at = greatest($2, voucher_asked_at + interval '1 millisecond'), voucher_off_at = null where id = $1 and status = 'Held' returning voucher_asked_at as "askedAt"`, [id, at]);
  if (!asked) return false;
  const { askedAt } = asked;
  const made = await create(liteApi, voucherCode, amount, at);
  if (typeof made === "number") {
    await saveVoucher(db, id, made);
    return true;
  }
  // Certain only if nobody asked before, or got the same answer.
  if (made === "refused" && (voucherAskedAt === null || voucherOffAt !== null)) {
    await db.run("update rewards.redemptions set voucher_off_at = $3 where id = $1 and voucher_asked_at = $2 and supplier_voucher_id is null", [id, askedAt, at]);
  }
  return false;
}
/** Its ID, or whether Nuitée has certainly made none. */
const create = async (client: LiteApiClient, code: string, amount: number, at: Date): Promise<number | "refused" | "unknown"> => {
  // Vouchers last for whole days. This is the last on which a payment for this hold can still be booked.
  const lastDay = today(new Date(at.getTime() + paymentWindowMs + detailRetentionMs));
  try {
    return await createVoucher(client, {
      code, benefit: { kind: "fixed_amount", value: amount }, currency: "AUD", minimumSpend: 1, startsOn: today(at), endsOn: lastDay, usageLimit: 1, budget: null,
      terms: "For one booking.", description: "RTGT points",
    });
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    const isThere = error.kind === "Rejected" && /code already exists/i.test(error.supplierDescription ?? "");
    if (!isThere && (error.kind === "Rejected" || error.kind === "Unauthorised")) return "refused";
  }
  try {
    return (await findVoucher(client, code))?.id ?? "unknown";
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    return "unknown";
  }
};

/** Called as payment opens, in the same transaction: the points must still be held, or the voucher may be off by now. */
export const requireHeld = async (tx: Db, { id, customerId }: Redemption): Promise<void> => {
  await lockMember(tx, customerId);
  if (!(await tx.one("select 1 from rewards.redemptions where id = $1 and status = 'Held' for no key update", [id]))) throw new StaleCheckout();
};

/** Whether a paid checkout may be booked at the price its customer paid: it used no points, or its points have not gone back. */
export const keepsPoints = async (db: Db, checkout: Checkout): Promise<boolean> => currentRevision(checkout).points === null
  || await db.one("select 1 from rewards.redemptions where checkout_session_id = $1 and status in ('Held', 'Taken')", [checkout.id]) !== undefined;

export const startReturning = (tx: Db, { id }: Redemption, pointsBack: number, at: Date) =>
  tx.run("update rewards.redemptions set status = 'Returning', points_back = $2, returning_at = $3 where id = $1", [id, pointsBack, at]);

/** The booking is made, or staff say that points were used: they are. */
export async function take(tx: Db, redemption: Redemption, at: Date): Promise<void> {
  await tx.run("update rewards.redemptions set status = 'Taken', taken_at = $2 where id = $1", [redemption.id, at]);
  await addEntry(tx, { ...entryOf(redemption, "redeemed", at), kind: "Redeemed", reserved: -redemption.points });
}

/** Ends an attempt that opened no payment. One that a newer attempt has taken since, or that did open its payment, stays as it is. */
const dropAttempt = ({ db, now }: RedemptionServices, { id, customerId, checkoutId }: Redemption, upTo: Date): Promise<void> => db.transaction(async (tx) => {
  await lockMember(tx, customerId);
  const checkout = await tx.one<{ status: string }>("select status from booking.checkout_sessions where id = $1 for no key update", [checkoutId]);
  if (checkout && checkout.status !== "AwaitingAcceptance" && checkout.status !== "ReadyForPayment") return;
  const redemption = await lockOpen(tx, checkoutId);
  if (redemption?.id === id && redemption.status === "Held" && redemption.attemptedAt <= upTo) await startReturning(tx, redemption, redemption.points, now());
});

/** Gives the points of a payment attempt back, as far as that is possible now. The sweep does the rest. */
export async function giveBack(services: RedemptionServices, redemption: Redemption): Promise<void> {
  await dropAttempt(services, redemption, redemption.attemptedAt);
  await finishReturn(services, redemption.id);
}

/** Whether the voucher certainly cannot be used any more. */
async function isVoucherOff({ db, now, suppliers: { liteApi } }: RedemptionServices, { id, voucherCode, voucherAskedAt, voucherOffAt, supplierVoucherId }: Redemption): Promise<boolean> {
  if (voucherAskedAt === null || voucherOffAt !== null) return true;
  if (!liteApi) return false;
  try {
    let voucherId = supplierVoucherId;
    if (voucherId === null) {
      const lookedAt = now();
      const found = await findVoucher(liteApi, voucherCode);
      // One that was asked for just now may still be on its way.
      if (!found) return lookedAt.getTime() - voucherAskedAt!.getTime() >= lateVoucherMs;
      voucherId = found.id;
      await saveVoucher(db, id, voucherId);
    }
    return await setVoucherStatus(liteApi, voucherId, "inactive").then(() => true, async (error: unknown) => {
      if (!(error instanceof SupplierError) || error.kind !== "NotFound") throw error;
      // Gone, if the list says so too.
      return await findVoucher(liteApi, voucherCode) === null;
    });
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    return false;
  }
}

/** Switches the voucher off and then gives the points back, once. False when the voucher may still work, so that it has to be tried again. */
async function finishReturn(services: RedemptionServices, id: string): Promise<boolean> {
  const { db, now } = services;
  const waiting = await find(db, id);
  if (waiting?.status !== "Returning") return true;
  await db.run("update rewards.redemptions set tried_at = $2 where id = $1 and status = 'Returning'", [id, now()]);
  if (!(await isVoucherOff(services, waiting))) return false;
  // Nobody asks for it any more once its points are on their way back.
  await db.run("update rewards.redemptions set voucher_off_at = $2 where id = $1 and status = 'Returning' and voucher_asked_at is not null and voucher_off_at is null", [id, now()]);
  await db.transaction(async (tx) => {
    const { customerId } = waiting;
    await lockMember(tx, customerId);
    const redemption = await lockOpen(tx, waiting.checkoutId);
    // Another run may have been first.
    if (redemption?.id !== id || redemption.status !== "Returning") return;
    const at = now();
    const hasLeft = await isClosed(tx, customerId);
    const pointsBack = redemption.takenAt && hasLeft ? 0 : redemption.pointsBack!;
    await tx.run("update rewards.redemptions set status = 'Returned', points_back = $2, returned_at = $3 where id = $1", [id, pointsBack, at]);
    if (redemption.takenAt) {
      if (pointsBack > 0) await addEntry(tx, { ...entryOf(redemption, "returned", at), kind: "Returned", available: pointsBack });
    } else {
      await addEntry(tx, { ...entryOf(redemption, "released", at), kind: "Released", available: pointsBack, reserved: -pointsBack });
      // Code from before points could be used does not know that it has to keep the account open for them.
      if (hasLeft) await addEntry(tx, { customerId, kind: "Forfeited", available: -pointsBack, reason: "Account closed", dedupeKey: `redemption:${id}:forfeited`, createdAt: at });
    }
    await closeCases(tx, redemption, [slowReason, heldReason], "The voucher is off and the points are back.", at);
  });
  return true;
}

/** Finishes what a checkout's last change began, if it can be done now. */
export async function returnPointsOf(services: RedemptionServices, checkoutId: string): Promise<void> {
  const [waiting] = await services.db.query<{ id: string }>("select id from rewards.redemptions where checkout_session_id = $1 and status = 'Returning'", [checkoutId]);
  if (waiting) await finishReturn(services, waiting.id).catch(reportUnreturned(waiting.id));
}

/** Points that cannot be given back now must not stop anything else. The next sweep tries again. */
export const reportUnreturned = (redemptionId: string) => (error: unknown): void =>
  console.error(JSON.stringify({ message: "points could not be given back", redemptionId, ...causeOf(error) }));

const abandonedAfterMs = 15 * 60_000;
const slowAfterMs = 60 * 60_000;
const atOnce = 50;
const category = "Points";
const slowReason = "points_not_given_back";
/** Every booking that stands after its points went back has a case with this reason, open or not. The report finds it by that. */
export const bookedAfterReason = "booked_after_points_went_back";
const longHeldMs = 24 * 60 * 60_000;
const heldReason = "points_held_for_long";
/** Closes what staff were told, now that it is over. */
async function closeCases(tx: Db, { componentId }: Redemption, reasons: string[], note: string, at: Date): Promise<void> {
  for (const { id } of await tx.query<{ id: string }>(
    "select id from booking.operational_cases where component_booking_id = $1 and category = $2 and reason = any($3) and resolved_at is null", [componentId, category, reasons])) {
    await changeCase(tx, at, id, "points-return", { action: "resolve", note });
  }
}

/** Gives back the points of attempts that stopped before payment opened, and of bookings that were not made or were cancelled. Tells staff what takes long. */
export async function sweepRedemptions(services: RedemptionServices): Promise<void> {
  const { db, now } = services;
  const cutoff = new Date(now().getTime() - abandonedAfterMs);
  const left = await db.query<Redemption>(
    `select ${columns} from rewards.redemptions d left join booking.checkout_sessions s on s.id = d.checkout_session_id
      where d.status = 'Held' and d.attempted_at < $1 and (s.id is null or s.status in ('AwaitingAcceptance', 'ReadyForPayment')) order by d.attempted_at limit ${atOnce}`, [cutoff]);
  for (const redemption of left) await dropAttempt(services, redemption, cutoff).catch(reportUnreturned(redemption.id));

  // Those tried longest ago first, and no more after the first that fails: while Nuitée does not answer, each would wait for a minute.
  const returning = await db.query<{ id: string }>(
    `select id from rewards.redemptions where status = 'Returning' order by tried_at nulls first, returning_at limit ${atOnce}`);
  for (const { id } of returning) {
    const isDone = await finishReturn(services, id).catch((error: unknown) => {
      reportUnreturned(id)(error);
      return false;
    });
    if (!isDone) break;
  }

  const at = now().getTime();
  await tellStaff(services, slowReason, "status = 'Returning' and returning_at < $1 and alerted_at is null", "alerted_at", new Date(at - slowAfterMs));
  // Whatever keeps them: nothing takes a day to be paid and booked.
  await tellStaff(services, heldReason, "status = 'Held' and created_at < $1 and held_alerted_at is null", "held_alerted_at", new Date(at - longHeldMs));
}
async function tellStaff({ db, now }: RedemptionServices, reason: string, isLate: string, toldAt: string, since: Date): Promise<void> {
  const late = await db.query<{ id: string }>(`select id from rewards.redemptions where ${isLate} order by created_at limit ${atOnce}`, [since]);
  for (const { id } of late) {
    await db.transaction(async (tx) => {
      const redemption = await tx.one<{ componentId: string }>(
        `update rewards.redemptions set ${toldAt} = $3 where id = $2 and ${isLate} returning component_booking_id as "componentId"`, [since, id, now()]);
      if (redemption) await openCase(tx, now(), { scope: "redemption", key: [id], componentId: redemption.componentId, category, reason });
    }).catch(reportUnreturned(id));
  }
}

/** How many points go back with a refund: the same share of them, down to a thousandth. Money in cents. */
export const pointsForRefund = (points: number, refund: number, price: number): number =>
  Number(BigInt(points) * 1000n * BigInt(Math.min(Math.max(refund, 0), price)) / BigInt(price)) / 1000;

/** How many points come back for a booking that has stopped. Null while nobody knows what is refunded. */
async function comingBack(db: Db, checkout: Checkout, { componentId, points }: Redemption): Promise<number | null> {
  const refund = refundOf(checkout, componentId);
  if (!refund || refund.currency !== currentRevision(checkout).transactionCurrency) return null;
  const charged = toCents(chargedFor(checkout, componentId));
  if (refund.amount === null) return refund.paidAmount === null ? null : pointsForRefund(points, toCents(refund.paidAmount), charged);
  // The customer's own cancellation has worked it out from what the supplier said.
  const request = await readCancellation(db, componentId);
  return request?.refundAmount === refund.amount && request.pointsReturned != null ? request.pointsReturned : pointsForRefund(points, toCents(refund.amount), charged);
}

/** How the bookings and refunds of a checkout stood when it was last saved, by booking ID. */
export interface SavedState { statuses: ReadonlyMap<string, ComponentStatus>; refunds: ReadonlyMap<string, string | null> }
/** What is refunded, or null while nobody knows. */
export const knownRefund = ({ amount, paidAmount, currency }: Refund): string | null => (amount === null && paidAmount === null ? null : `${currency} ${amount ?? paidAmount}`);
/** Whether staff have decided how many points of this checkout come back. */
const isSettled = async (db: Db, checkoutId: string): Promise<boolean> => await db.one(
  "select 1 from rewards.redemption_settlements t join rewards.redemptions d on d.id = t.redemption_id where d.checkout_session_id = $1", [checkoutId]) !== undefined;
/** Whether the points used at this checkout stay used, all of them. */
export const arePointsKept = async (db: Db, checkoutId: string): Promise<boolean> =>
  await db.one("select 1 from rewards.redemptions where checkout_session_id = $1 having bool_or(status = 'Taken') and not bool_or(status in ('Returning', 'Returned') and points_back > 0)", [checkoutId]) !== undefined;
/** Whether points of this booking can still come back when it is cancelled. */
export const canComeBack = async (db: Db, checkoutId: string): Promise<boolean> =>
  await db.one("select 1 from rewards.redemptions where checkout_session_id = $1 and status = 'Taken'", [checkoutId]) !== undefined && !(await isSettled(db, checkoutId));

/** Called with every save of a checkout that ever had points on it: they follow its booking. The save has locked the member and the checkout. */
export async function followWithPoints(tx: Db, checkout: Checkout, last: SavedState | undefined): Promise<void> {
  // Points are for one booking alone.
  const { id: componentId, status } = checkout.components[0]!;
  const revision = currentRevision(checkout);
  const at = new Date(checkout.updatedAt);
  const redemption = await lockOpen(tx, checkout.id);
  const before = last?.statuses.get(componentId);
  if (isBooked(status) && before !== status && revision.points !== null && (!redemption || redemption.status === "Returning")) {
    // It must not happen, since the voucher was off. Staff have to look at what was charged.
    await openCase(tx, at, { scope: "redemption-booked", key: [checkout.id], componentId, category, reason: bookedAfterReason });
  }
  if (redemption?.status === "Held") {
    const hasEnded = status === "Failed" || status === "RefundRequired" || checkout.status === "Expired" || checkout.status === "Failed";
    const isReplaced = checkout.payments.length === 0 && redemption.revision !== revision.number;
    if (hasEnded || isReplaced) {
      await startReturning(tx, redemption, redemption.points, at);
      return;
    }
    // A cancelled booking was made before, and may have been charged.
    if (!isBooked(status) && status !== "Cancelled") return;
    await take(tx, redemption, at);
    await closeCases(tx, redemption, [heldReason], "The booking is made and the points are used.", at);
  }
  if (!isStopped(status)) return;
  if (await isSettled(tx, checkout.id)) {
    // Staff have decided how many come back. They may want to look again when more is known.
    const refund = refundOf(checkout, componentId);
    const known = refund ? knownRefund(refund) : null;
    const reason = before !== status && redemption?.status === "Taken" ? "stopped_after_points_were_settled"
      : known !== null && last && known !== (last.refunds.get(componentId) ?? null) ? "refund_after_points_were_settled" : null;
    if (reason) await openCase(tx, at, { scope: "redemption-settled", key: [checkout.id], componentId, category, reason });
    return;
  }
  if (!redemption || redemption.status === "Returning") return;
  const pointsBack = await comingBack(tx, checkout, redemption);
  if (pointsBack) await startReturning(tx, redemption, pointsBack, at);
}

/** Whether points are held for a booking that is still being paid or made, or for one that failed and whose voucher is not off yet. */
export const hasPointsHeld = async (db: Db, customerId: string): Promise<boolean> =>
  await db.one("select 1 from rewards.redemptions where customer_id = $1 and status in ('Held', 'Returning') and taken_at is null", [customerId]) !== undefined;

/** The points of cancelled bookings that are on their way back. */
export const pointsOnTheirWay = async (db: Db, customerId: string): Promise<number> => addPoints(...(await db.query<{ points: number }>(
  "select points_back as points from rewards.redemptions where customer_id = $1 and status = 'Returning' and taken_at is not null", [customerId])).map(({ points }) => points));
