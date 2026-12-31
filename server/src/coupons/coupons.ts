import { randomBytes } from "node:crypto";
import type { Services } from "../lib/api.ts";
import { localTime } from "../lib/dates.ts";
import type { Db } from "../lib/db.ts";
import { isUuid, uuidv7 } from "../lib/ids.ts";
import { fromCents, toCents } from "../lib/money.ts";
import { SupplierError } from "../suppliers/http.ts";
import type { LiteApiClient } from "../suppliers/liteapi.ts";
import { createVoucher, findVoucher, setVoucherStatus } from "../suppliers/vouchers.ts";
import type { Benefit } from "./discount.ts";

export interface CouponInput {
  /** Null when any customer may use it. */
  customerId: string | null;
  benefit: Benefit;
  minimumSpend: number;
  startsOn: string;
  endsOn: string;
  usageLimit: number;
  budget: number | null;
  reason: string;
  terms: string;
  checkoutId: string | null;
  supportTicketId: string | null;
}
export type CouponStatus = "Creating" | "Active" | "Inactive" | "Unconfirmed" | "Refused";
export interface Coupon extends CouponInput {
  id: string;
  code: string;
  currency: "AUD";
  /** The limit less the uses that are reserved or used. */
  usesLeft: number;
  status: CouponStatus;
  supplierVoucherId: number | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}
export interface CouponEvent {
  action: "Created" | "Activated" | "Deactivated" | "Unconfirmed" | "Refused";
  /** The name of whoever did it, or their account ID when the account is gone. */
  actor: string;
  /** What staff wrote, or what came of asking Nuitée, such as voucher_refused. */
  reason: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown>;
  createdAt: Date;
}
export type CouponResult = { ok: true; coupon: Coupon } | { ok: false; code: string };
type CouponServices = Pick<Services, "db" | "now" | "suppliers" | "couponsEnabled">;

const failed = (code: string) => ({ ok: false, code }) as const;

const maximumResults = 50;
const usesLeft = `greatest(c.usage_limit - (select count(*) from booking.coupon_uses u where u.coupon_id = c.id and u.status in ('Reserved', 'Used')), 0)`;
const couponsSql = `
  select c.id, c.code, c.customer_id as "customerId", c.kind, c.value, c.maximum_discount as maximum, c.currency, c.minimum_spend as "minimumSpend",
         c.starts_on as "startsOn", c.ends_on as "endsOn", c.usage_limit as "usageLimit", ${usesLeft} as "usesLeft", c.budget, c.status, c.reason, c.terms,
         c.checkout_session_id as "checkoutId", c.support_ticket_id as "supportTicketId", c.supplier_voucher_id as "supplierVoucherId",
         c.created_by as "createdBy", c.created_at as "createdAt", c.updated_at as "updatedAt"
    from booking.coupons c`;
type Row = Omit<Coupon, "benefit"> & { kind: Benefit["kind"]; value: number; maximum: number | null };
const toCoupon = ({ kind, value, maximum, ...rest }: Row): Coupon =>
  ({ ...rest, benefit: kind === "percentage" ? { kind, value, maximum: maximum! } : { kind, value } });

export const findCoupon = async (db: Db, id: string): Promise<Coupon | undefined> => {
  const row = await db.one<Row>(`${couponsSql} where c.id = $1`, [id]);
  return row && toCoupon(row);
};

export const findCouponByCode = async (db: Db, code: string): Promise<Coupon | undefined> => {
  const row = await db.one<Row>(`${couponsSql} where c.code = $1`, [code]);
  return row && toCoupon(row);
};

/** The newest coupons, by part of a code or a whole customer ID. */
export const findCoupons = async (db: Db, query: string): Promise<Coupon[]> => {
  const wanted = query.trim();
  const condition = isUuid(wanted) ? "c.customer_id = $1::uuid" : "position(upper($1) in c.code) > 0";
  return (await db.query<Row>(`${couponsSql} where ${condition} order by c.created_at desc, c.id desc limit ${maximumResults}`, [wanted])).map(toCoupon);
};

/** Coupon dates are days in Sydney. */
export const today = (now: Date): string => localTime(now, "Australia/Sydney")!.slice(0, 10);

/** What a customer can use today. Coupons for anyone are left out: those are given out by code. */
export const couponsFor = async (db: Db, customerId: string, now: Date): Promise<Coupon[]> => (await db.query<Row>(
  `${couponsSql} where c.customer_id = $1 and c.status = 'Active' and $2::date between c.starts_on and c.ends_on and ${usesLeft} > 0
    order by c.ends_on, c.id`, [customerId, today(now)])).map(toCoupon);

export const couponEvents = (db: Db, id: string): Promise<CouponEvent[]> => db.query<CouponEvent>(
  `select e.action, coalesce(u.name, e.actor_subject) as actor, e.reason, e.before_json as before, e.after_json as after, e.created_at as "createdAt"
     from booking.coupon_events e left join auth."user" u on u.id = e.actor_subject
    where e.coupon_id = $1 order by e.id`, [id]);

export interface CouponUse { checkoutId: string; discount: number; status: "Reserved" | "Used" | "Released"; updatedAt: Date }
/** The newest checkouts that took a coupon, how many there are, and how many of all of them count against its limit. */
export const couponUses = async (db: Db, id: string): Promise<{ total: number; taken: number; uses: CouponUse[] }> => {
  const rows = await db.query<CouponUse & { total: number; taken: number }>(
    `select checkout_session_id as "checkoutId", discount, status, updated_at as "updatedAt", count(*) over () as total,
            count(*) filter (where status in ('Reserved', 'Used')) over () as taken
       from booking.coupon_uses where coupon_id = $1 order by created_at desc, checkout_session_id limit ${maximumResults}`, [id]);
  return { total: rows[0]?.total ?? 0, taken: rows[0]?.taken ?? 0, uses: rows };
};

const hasCents = (amount: number): boolean => Number.isSafeInteger(toCents(amount)) && fromCents(toCents(amount)) === amount;
const isPositive = (amount: number): boolean => hasCents(amount) && toCents(amount) > 0;
const isDate = (value: string): boolean =>
  /^2\d{3}-\d\d-\d\d$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
/** Generous, and low enough that the uses times the discount always stays exact. */
const mostUses = 100_000;
const greatestAmountCents = 100_000_00;

const textProblem = (name: "reason" | "terms", value: string): string | null =>
  value.trim() === "" ? `coupon_${name}_required` : value.trim().length > 500 ? `coupon_${name}_too_long` : null;

const benefitProblem = (benefit: Benefit): string | null => {
  if (benefit.kind === "fixed_amount") return isPositive(benefit.value) ? null : "coupon_value_invalid";
  if (!isPositive(benefit.value) || toCents(benefit.value) > 10_000) return "coupon_percentage_invalid";
  return isPositive(benefit.maximum) ? null : "coupon_maximum_invalid";
};

/** Says what is wrong with a coupon, or null. */
export const problemWith = async (db: Db, now: Date, input: CouponInput): Promise<string | null> => {
  const written = textProblem("reason", input.reason) ?? textProblem("terms", input.terms) ?? benefitProblem(input.benefit);
  if (written) return written;
  if (!isDate(input.startsOn) || !isDate(input.endsOn)) return "coupon_dates_invalid";
  if (input.endsOn < input.startsOn) return "coupon_end_before_start";
  if (input.endsOn < today(now)) return "coupon_already_ended";
  if (!hasCents(input.minimumSpend) || toCents(input.minimumSpend) < 0) return "coupon_minimum_spend_invalid";
  if (!Number.isInteger(input.usageLimit) || input.usageLimit < 1) return "coupon_usage_limit_invalid";
  if (input.usageLimit > mostUses) return "coupon_usage_limit_too_high";
  if (input.budget !== null && !isPositive(input.budget)) return "coupon_budget_invalid";
  const { benefit } = input;
  const amounts = [benefit.kind === "fixed_amount" ? benefit.value : benefit.maximum, input.minimumSpend, input.budget ?? 0];
  if (amounts.some((amount) => toCents(amount) > greatestAmountCents)) return "coupon_amount_too_high";

  const find = async <T>(sql: string, id: string) => (isUuid(id) ? db.one<T>(sql, [id]) : undefined);
  const { customerId, checkoutId, supportTicketId } = input;
  if (customerId !== null && !(await find("select id from consumer.customers where id = $1", customerId))) return "coupon_customer_not_found";
  if (checkoutId !== null) {
    const checkout = await find<{ owner: string }>("select customer_id as owner from booking.checkout_sessions where id = $1", checkoutId);
    if (!checkout) return "coupon_checkout_not_found";
    if (customerId !== null && checkout.owner !== customerId.toLowerCase()) return "coupon_checkout_not_the_customers";
  }
  if (supportTicketId !== null) {
    // A ticket names its writer by sign-in, a guest's ticket nobody. A writer without a customer record is still somebody else.
    const ticket = await find<{ subject: string | null; owner: string | null }>(
      `select t.customer_subject as subject, u.id as owner from support.support_tickets t left join consumer.customers u on u.subject = t.customer_subject
        where t.id = $1`, supportTicketId);
    if (!ticket) return "coupon_support_ticket_not_found";
    if (customerId !== null && ticket.subject !== null && ticket.owner !== customerId.toLowerCase()) return "coupon_support_ticket_not_the_customers";
  }
  return null;
};

// 32 characters that are not mistaken for each other, so a random byte picks one evenly.
const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const newCode = (): string => `RTGT-${Array.from(randomBytes(10), (byte) => alphabet[byte % alphabet.length]).join("")}`;

type Settled = Pick<Coupon, "supplierVoucherId"> & { status: Exclude<CouponStatus, "Creating"> };
type Outcome = Settled & { reason: string };
const actionFor = { Active: "Activated", Inactive: "Deactivated", Unconfirmed: "Unconfirmed", Refused: "Refused" } as const;

const addEvent = (db: Db, now: Date, couponId: string, event: Omit<CouponEvent, "createdAt">) => db.run(
  `insert into booking.coupon_events (coupon_id, action, actor_subject, reason, before_json, after_json, created_at) values ($1, $2, $3, $4, $5, $6, $7)`,
  [couponId, event.action, event.actor, event.reason, event.before && JSON.stringify(event.before), JSON.stringify(event.after), now]);

/** Longer than any one call to Nuitée can take. After this whoever claimed the coupon is presumed gone. */
const claimMs = 5 * 60_000;

/** Lets one caller at a time talk to Nuitée about a coupon. Returns the claim, or null when someone else holds it. */
const claim = async (db: Db, now: Date, coupon: Coupon): Promise<Date | null> => (await db.run(
  `update booking.coupons set claimed_at = $3 where id = $1 and status = $2 and (claimed_at is null or claimed_at <= $4)`,
  [coupon.id, coupon.status, now, new Date(now.getTime() - claimMs)])) ? now : null;

/** Starts the time again. Null when someone else took over. */
const renew = async (db: Db, now: Date, coupon: Coupon, claimed: Date): Promise<Date | null> => (await db.run(
  "update booking.coupons set claimed_at = $3 where id = $1 and claimed_at = $2", [coupon.id, claimed, now])) ? now : null;

/** Why a claim was refused or lost: the coupon has moved on, or someone is still busy with it. */
const notOurs = async (db: Db, coupon: Coupon) => failed((await db.one(
  "select 1 from booking.coupons where id = $1 and status <> $2 and claimed_at is null", [coupon.id, coupon.status]))
  ? "coupon_changed" : "coupon_in_progress");

const release = (db: Db, coupon: Coupon, claimed: Date) =>
  db.run("update booking.coupons set claimed_at = null where id = $1 and claimed_at = $2", [coupon.id, claimed]);

/** Saves what came of a claim, with its event. Changes nothing and returns false when someone else took over. */
const settle = async (db: Db, now: Date, staff: string, coupon: Coupon, claimed: Date, { reason, ...after }: Outcome): Promise<boolean> => {
  const isSaved = after.status === coupon.status ? (await release(db, coupon, claimed)) > 0 : await db.transaction(async (tx) => {
    const changed = await tx.run(
      `update booking.coupons set status = $4, supplier_voucher_id = $5, claimed_at = null, updated_at = $6 where id = $1 and status = $2 and claimed_at = $3`,
      [coupon.id, coupon.status, claimed, after.status, after.supplierVoucherId, now]);
    if (changed === 0) return false;
    const before = { status: coupon.status, supplierVoucherId: coupon.supplierVoucherId };
    await addEvent(tx, now, coupon.id, { action: actionFor[after.status], actor: staff, reason, before, after });
    return true;
  });
  if (!isSaved) console.error(JSON.stringify({ message: "coupon outcome dropped", couponId: coupon.id, outcome: after.status }));
  return isSaved;
};
const asItStands = async (db: Db, id: string): Promise<CouponResult> => ({ ok: true, coupon: (await findCoupon(db, id))! });

const report = (coupon: Coupon, error: unknown) =>
  console.error(JSON.stringify({ message: "coupon voucher call failed", couponId: coupon.id, error: String(error) }));

const unconfirmed: Outcome = { status: "Unconfirmed", supplierVoucherId: null, reason: "voucher_unconfirmed" };

/** Null when Nuitée certainly has no voucher with the code. */
const lookUp = async (client: LiteApiClient, coupon: Coupon): Promise<Outcome | null> => {
  try {
    const voucher = await findVoucher(client, coupon.code);
    return voucher && { status: voucher.status.toLowerCase() === "active" ? "Active" : "Inactive", supplierVoucherId: voucher.id, reason: "voucher_found" };
  } catch (error) {
    report(coupon, error);
    return unconfirmed;
  }
};

const create = async (client: LiteApiClient, coupon: Coupon): Promise<Outcome> => {
  try {
    return { status: "Active", supplierVoucherId: await createVoucher(client, coupon), reason: "voucher_created" };
  } catch (error) {
    report(coupon, error);
    if (!(error instanceof SupplierError)) return unconfirmed;
    // An earlier attempt got through after all.
    if (error.kind === "Rejected" && /code already exists/i.test(error.supplierDescription ?? "")) return (await lookUp(client, coupon)) ?? unconfirmed;
    return error.kind === "Rejected" || error.kind === "Unauthorised"
      ? { status: "Refused", supplierVoucherId: null, reason: "voucher_refused" } : unconfirmed;
  }
};

const findRequest = async (db: Db, requestId: string): Promise<CouponResult | null> => {
  const found = await db.one<{ id: string }>("select id from booking.coupons where request_id = $1", [requestId]);
  return found ? asItStands(db, found.id) : null;
};

/** Issues a coupon once per request ID. Its status says what Nuitée made of it. */
export async function issueCoupon(services: CouponServices, staffSubject: string, input: CouponInput, requestId: string): Promise<CouponResult> {
  const { db, suppliers: { liteApi } } = services;
  if (!isUuid(requestId)) return failed("coupon_request_invalid");
  // First, so that asking again after a lost answer never hides a live coupon.
  const earlier = await findRequest(db, requestId);
  if (earlier) return earlier;
  if (!services.couponsEnabled) return failed("coupons_off");
  if (!liteApi) return failed("coupon_supplier_unavailable");
  const now = services.now();
  const problem = await problemWith(db, now, input);
  if (problem) return failed(problem);

  const { benefit } = input;
  const [id, code, reason, terms] = [uuidv7(now), newCode(), input.reason.trim(), input.terms.trim()];
  // Saved before the call, so that a voucher never exists without a record of it.
  const isNew = await db.transaction(async (tx) => {
    const added = await tx.run(
      `insert into booking.coupons
         (id, request_id, code, customer_id, kind, value, maximum_discount, currency, minimum_spend, starts_on, ends_on, usage_limit, budget,
          status, reason, terms, checkout_session_id, support_ticket_id, claimed_at, created_by, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, 'AUD', $8, $9, $10, $11, $12, 'Creating', $13, $14, $15, $16, $18, $17, $18, $18)
       on conflict (request_id) do nothing`,
      [id, requestId, code, input.customerId, benefit.kind, benefit.value, benefit.kind === "percentage" ? benefit.maximum : null, input.minimumSpend,
        input.startsOn, input.endsOn, input.usageLimit, input.budget, reason, terms, input.checkoutId, input.supportTicketId, staffSubject, now]);
    if (added === 0) return false;
    const { customerId, minimumSpend, startsOn, endsOn, usageLimit, budget, checkoutId, supportTicketId } = input;
    await addEvent(tx, now, id, {
      action: "Created", actor: staffSubject, reason, before: null,
      after: { status: "Creating", code, customerId, benefit, currency: "AUD", minimumSpend, startsOn, endsOn, usageLimit, budget, checkoutId, supportTicketId },
    });
    return true;
  });
  // The same request arrived twice at once.
  if (!isNew) return (await findRequest(db, requestId))!;
  const coupon = (await findCoupon(db, id))!;
  await settle(db, services.now(), staffSubject, coupon, now, await create(liteApi, coupon));
  return asItStands(db, id);
}

/** Settles a coupon whose voucher may or may not exist: takes the voucher Nuitée has, or creates it with the same code. */
export async function reconcileCoupon(services: CouponServices, staffSubject: string, id: string): Promise<CouponResult> {
  const { db, suppliers: { liteApi } } = services;
  if (!services.couponsEnabled) return failed("coupons_off");
  if (!liteApi) return failed("coupon_supplier_unavailable");
  const coupon = await findCoupon(db, id);
  if (!coupon) return failed("coupon_not_found");
  if (coupon.status !== "Unconfirmed" && coupon.status !== "Creating") return failed("coupon_status_conflict");
  let claimed = await claim(db, services.now(), coupon);
  if (!claimed) return notOurs(db, coupon);

  let outcome = await lookUp(liteApi, coupon);
  if (!outcome) {
    // Reading a long list can outlast the claim, and only its holder may create.
    claimed = await renew(db, services.now(), coupon, claimed);
    if (!claimed) return notOurs(db, coupon);
    outcome = await create(liteApi, coupon);
  }
  await settle(db, services.now(), staffSubject, coupon, claimed, outcome);
  return asItStands(db, id);
}

/** Switches a coupon on or off, at Nuitée first. Switching off works even while coupons are off. */
export async function setCouponStatus(
  services: CouponServices, staffSubject: string, id: string, status: "Active" | "Inactive", reason: string,
): Promise<CouponResult> {
  const { db, suppliers: { liteApi } } = services;
  if (status === "Active" && !services.couponsEnabled) return failed("coupons_off");
  if (!liteApi) return failed("coupon_supplier_unavailable");
  const problem = textProblem("reason", reason);
  if (problem) return failed(problem);
  const coupon = await findCoupon(db, id);
  if (!coupon) return failed("coupon_not_found");
  if (coupon.status !== (status === "Active" ? "Inactive" : "Active")) return failed("coupon_status_conflict");
  const claimed = await claim(db, services.now(), coupon);
  if (!claimed) return notOurs(db, coupon);

  const { supplierVoucherId } = coupon;
  try {
    await setVoucherStatus(liteApi, supplierVoucherId!, status === "Active" ? "active" : "inactive");
  } catch (error) {
    report(coupon, error);
    // A voucher that is gone is as good as switched off.
    if (status === "Active" || !(error instanceof SupplierError) || error.kind !== "NotFound") {
      await release(db, coupon, claimed);
      return failed("coupon_supplier_failed");
    }
  }
  const isSaved = await settle(db, services.now(), staffSubject, coupon, claimed, { status, supplierVoucherId, reason: reason.trim() });
  return isSaved ? asItStands(db, id) : notOurs(db, coupon);
}
