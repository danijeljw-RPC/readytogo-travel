import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { DataKeys } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { markUsed, wasUsed } from "../lib/idempotency.ts";
import { sha256Hex, uuidv7 } from "../lib/ids.ts";
import { fromCents, toCents } from "../lib/money.ts";
import { seal, unseal } from "../lib/protect.ts";
import type { SelectedService } from "../search/facts.ts";
import { SupplierError } from "../suppliers/http.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import { openCase } from "./cases.ts";
import type { Checkout, Component, PaymentReport } from "./checkout.ts";
import { enqueueExtrasFailed, isBooked } from "./customer-messages.ts";
import { type ChosenExtra, choose, type ExtraCategory, extrasBody, type Flyer, isSold, mayHave } from "./extras.ts";
import { recordLaterSale } from "./extra-sales.ts";
import { flightsAhead } from "./flight-requests.ts";
import { type BookingServices, paymentIntentId, readPayment } from "./payment.ts";
import { StaleCheckout } from "./stale.ts";
import { loadCheckout, saveCheckout } from "./store.ts";
import { type LaterCatalogue, type LaterSale, logSupplierFailure, type SupplierCheckout, supplierCheckout } from "./suppliers.ts";

// Seats and bags for a flight whose tickets are issued. Nuitée makes a new payment for them, which is only authorised when the customer pays. It sells them when we confirm,
// takes the money for what was sold, and lets the rest go. The selection has an ID that it sells once at most, so confirming again is safe and choosing again is not.
// Nothing here touches the payment of the flight, and none of it is ever paid for by us.

const minute = 60_000;
const hour = 60 * minute;
/** Longer than a request to the supplier may take. */
const leaseMs = 4 * minute;
const payMs = 30 * minute;
const staffAfterMs = 24 * hour;

export const laterExtrasBody = z.strictObject({ extras: extrasBody.shape.extras, returnTo: z.string().max(100) });

interface Row {
  id: string; checkoutId: string; componentId: string; batchId: string | null; paymentReference: string; protectedDetails: string | null; returnTo: string; services: SelectedService[];
  amount: number; fee: number; soldAmount: number | null; currency: string; status: "Preparing" | "AwaitingPayment" | "Confirming" | "Sold" | "Failed" | "Clearing" | "Cancelled"; failureCode: string | null;
  createdAt: Date; expiresAt: Date; confirmedAt: Date | null; updatedAt: Date;
}
export type LaterExtras = Row;
const columns = `id, checkout_session_id as "checkoutId", component_booking_id as "componentId", batch_id as "batchId", payment_reference as "paymentReference", protected_details as "protectedDetails",
  return_to as "returnTo", services, amount::float8 as amount, fee::float8 as fee, sold_amount::float8 as "soldAmount", currency, status, failure_code as "failureCode", created_at as "createdAt", expires_at as "expiresAt", confirmed_at as "confirmedAt", updated_at as "updatedAt"`;
const findRow = (db: Db, id: string) => db.one<Row>(`select ${columns} from booking.later_extras where id = $1`, [id]);
const findOpen = (db: Db, componentId: string) =>
  db.one<Row>(`select ${columns} from booking.later_extras where component_booking_id = $1 and status in ('Preparing', 'AwaitingPayment', 'Confirming', 'Clearing')`, [componentId]);
const hashOf = (token: string) => sha256Hex(token).toUpperCase();
export const findLaterExtras = (db: Db, token: string) => db.one<Row>(`select ${columns} from booking.later_extras where browser_token_hash = $1`, [hashOf(token)]);

interface Details { browserToken: string; paymentSecret: string }
const purpose = "later-extras";
export const laterDetails = (keys: DataKeys, { protectedDetails, paymentReference }: Row): Details | null => protectedDetails ? unseal<Details>(keys, purpose, paymentReference, protectedDetails) : null;

/** Moves a sale on, unless somebody else has. */
const move = async (db: Db, now: Date, { id }: Row, from: Row["status"], to: Row["status"], dueAt: Date | null, failureCode: string | null = null): Promise<boolean> => await db.run(
  `update booking.later_extras set status = $3::varchar, due_at = $4, failure_code = $5, updated_at = $6, confirmed_at = case when $3::varchar = 'Confirming' then coalesce(confirmed_at, $6) else confirmed_at end
    where id = $1 and status = $2`, [id, from, to, dueAt, failureCode, now]) > 0;
const lookAgain = (db: Db, { id }: Row, at: Date | null) => db.run("update booking.later_extras set due_at = $2 where id = $1", [id, at]);

const supplierOf = (services: BookingServices): SupplierCheckout["later"] => supplierCheckout(services.suppliers, LITEAPI).later;
const componentOf = (checkout: Checkout, { componentId }: Row): Component => checkout.components.find(({ id }) => id === componentId)!;
async function readPaymentOf(services: BookingServices, sale: Row) {
  const details = laterDetails(services.payments.dataKeys, sale);
  return details ? readPayment(services.suppliers, details.paymentSecret, sale.amount, sale.currency) : { status: "OutcomeUnknown" as const, received: null };
}
const paymentOf = async (services: BookingServices, sale: Row): Promise<PaymentReport["status"]> => (await readPaymentOf(services, sale)).status;
const isPaid = (status: PaymentReport["status"]): boolean => status === "Authorised" || status === "Captured";

const plain = (name: string) => name.normalize("NFD").replace(/[^\p{L}]/gu, "").toUpperCase();
/** Where the supplier has each of our travellers. Two of the same name cannot be told apart, and one that it does not have is left out. */
function seatedAs(checkout: Checkout, component: Component, { passengers }: LaterCatalogue): (Flyer & { passengerIndex: number })[] {
  const ours = checkout.travellers.filter(({ offerId }) => offerId === component.offerId);
  const theirs = passengers.map(({ givenName, familyName }) => plain(givenName + familyName));
  return ours.flatMap(({ travellerId, givenName, familyName, isMinor }) => {
    const name = plain(givenName + familyName);
    const passengerIndex = theirs.indexOf(name);
    const type = passengers[passengerIndex]?.type;
    const isClear = name !== "" && theirs.lastIndexOf(name) === passengerIndex && ours.filter((other) => plain(other.givenName + other.familyName) === name).length === 1;
    return type && isClear ? [{ travellerId, passengerIndex, type, isMinor }] : [];
  });
}

/** What the supplier still sells for this booking, without what has left or cannot be told apart. Null when it sells nothing. */
async function catalogueOf(services: BookingServices, checkout: Checkout, component: Component, isFresh: boolean) {
  const ahead = await flightsAhead(services, checkout, component, "LaterSeatsAndBags");
  const later = ahead.length > 0 ? supplierOf(services) : undefined;
  if (!later || !component.providerBookingReference) return null;
  const found = await later.catalogue(component.providerBookingReference, isFresh);
  if (!found || found.expiresAt.getTime() <= services.now().getTime()) return null;
  const isAhead = new Set(ahead.map(({ identity }) => identity));
  const segments = found.offered.segments.filter(({ number, origin, destination, departure }) => isAhead.has(`${number}-${origin}-${destination}-${departure.slice(0, 10).replaceAll("-", "")}`));
  const keys = new Set(segments.map(({ key }) => key));
  // One that costs nothing makes no payment, and nothing says how it would be added then.
  const extras = found.offered.extras.filter((extra) => isSold(extra.category) && extra.amount !== null && extra.amount > 0 && keys.has(extra.segmentKey));
  const flyers = seatedAs(checkout, component, found);
  // An airline takes neither a second seat nor a second bag for the same flight once the tickets are issued.
  const taken = flyers.flatMap(({ travellerId, passengerIndex }) => segments.flatMap(({ origin, destination }, segment) => (["seat", "bag"] as const).flatMap((category) =>
    found.booked.some((service) => service.passengerIndex === passengerIndex && service.category === category && service.status !== "Failed" && service.origin === origin && service.destination === destination)
      || checkout.extraSales.some((sale) => sale.componentBookingId === component.id && sale.travellerId === travellerId && sale.category === category && sale.status !== "Failed" && sale.origin === origin && sale.destination === destination)
      ? [{ travellerId, segment, category }] : [])));
  return { ...found, offered: { segments, extras }, flyers, taken };
}

/** What a customer can add to a booked flight, and the sale that is under way. Nothing can be added when `isOpen` is false. */
export async function offeredLater(services: BookingServices, checkout: Checkout, component: Component) {
  const sale = await findOpen(services.db, component.id);
  const details = sale && laterDetails(services.payments.dataKeys, sale);
  const isPayable = sale?.status === "AwaitingPayment" && sale.expiresAt > services.now();
  const pending = !sale || sale.status === "Preparing" || sale.status === "Clearing" || (sale.status === "AwaitingPayment" && !isPayable) ? null : {
    status: isPayable ? "AwaitingPayment" as const : "Confirming" as const, total: sale.amount, currency: sale.currency, paymentUrl: isPayable && details ? pageOf(services, details) : null,
    extras: sale.services.map(({ travellerId, name, seat, origin, destination, quantity }) => ({ travellerId, name, seat, origin, destination, quantity })),
  };
  const closed = { isOpen: false, currency: sale?.currency ?? "AUD", travellers: [], segments: [], extras: [], taken: [], pending };
  if (pending?.status === "Confirming") return closed;
  const found = await catalogueOf(services, checkout, component, false);
  if (!found) return closed;
  const { offered: { segments, extras }, flyers, taken, currency } = found;
  return {
    ...closed, isOpen: true, currency, taken, travellers: flyers.map(({ travellerId, type, isMinor }) => ({ travellerId, type, isMinor })),
    segments: segments.map(({ key: _, ...segment }) => segment),
    extras: extras.map(({ serviceId: _, segmentKey, ...extra }) => ({ ...extra, segment: segments.findIndex(({ key }) => key === segmentKey) })),
  };
}
const pageOf = ({ payments }: BookingServices, { browserToken }: Details): string => new URL(`/pay/${browserToken}`, payments.baseUrl).href;

type Chosen = { paymentUrl: string | null } | { refused: string; status: 400 | 409 | 502 };
const refused = (status: 400 | 409 | 502, code: string): Chosen => ({ refused: code, status });

/** Replaces what is waiting to be paid for. An empty list takes it off. Repeating a request answers with the sale that it made. */
export async function chooseLater(services: BookingServices, checkout: Checkout, component: Component, chosen: readonly ChosenExtra[], returnTo: string, key: string): Promise<Chosen> {
  const { db, now, payments } = services;
  if (!Object.hasOwn(payments.returnTargets, returnTo)) return refused(400, "return_target_invalid");
  const known = await db.one<Row>(`select ${columns} from booking.later_extras where component_booking_id = $1 and request_key = $2`, [component.id, key]);
  const knownDetails = known && laterDetails(payments.dataKeys, known);
  if (known && known.status !== "Preparing") return known.status === "AwaitingPayment" && knownDetails ? { paymentUrl: pageOf(services, knownDetails) } : refused(409, "flight_services_changing");
  // A late repeat must not take off what was chosen since.
  const removal = { customerId: checkout.customerId, operation: `RemoveLaterExtras:${component.id}`, key };
  if (chosen.length === 0 && await wasUsed(db, removal)) return { paymentUrl: null };
  const reference = component.providerBookingReference;
  try {
    const open = await findOpen(db, component.id);
    const later = supplierOf(services);
    if (!later || !reference) return refused(409, "flight_services_closed");
    if (open) {
      // Its owner may still be waiting for the supplier.
      if (open.status === "Preparing" && now().getTime() - open.createdAt.getTime() < leaseMs) return refused(409, "flight_services_changing");
      if (open.status === "Clearing") return refused(409, "flight_services_changing");
      if (open.status === "Confirming") return refused(409, "payment_already_started");
      if (open.status === "AwaitingPayment") {
        const status = await paymentOf(services, open);
        if (status !== "ActionRequired" && status !== "Failed") return refused(409, "payment_already_started");
      }
    }
    if (chosen.length === 0) {
      const note = (tx: Db) => markUsed(tx, now(), removal);
      if (open?.status === "AwaitingPayment") return await cancel(services, open, reference, note) ? { paymentUrl: null } : refused(409, "flight_services_changing");
      if (open && !(await cancel(services, open, reference))) return refused(409, "flight_services_changing");
      await note(db);
      return { paymentUrl: null };
    }
    const found = await catalogueOf(services, checkout, component, true);
    if (!found) return refused(409, "flight_services_closed");
    const picked = choose(found.offered, found.flyers, chosen, new Set<ExtraCategory>(["seat", "bag"]));
    if (!picked.ok) return refused(picked.code === "flight_services_invalid" ? 400 : 409, picked.code);
    const wanted = picked.services.map((service) => ({ ...service, passengerIndex: found.flyers.find(({ travellerId }) => travellerId === service.travellerId)!.passengerIndex }));
    const places = wanted.map(({ travellerId, category, origin, destination }) => JSON.stringify([travellerId, category, origin, destination]));
    const isTaken = found.taken.some(({ travellerId, segment, category }) => places.includes(JSON.stringify([travellerId, category, found.offered.segments[segment]!.origin, found.offered.segments[segment]!.destination])));
    if (isTaken) return refused(409, "flight_services_taken");

    const at = now();
    const details = { browserToken: randomBytes(32).toString("hex"), paymentSecret: "" };
    const sale: Row = {
      id: uuidv7(at), checkoutId: checkout.id, componentId: component.id, batchId: null, paymentReference: `rtgtpay_${uuidv7(at).replaceAll("-", "")}`, protectedDetails: null, returnTo, services: wanted,
      amount: 0, fee: 0, soldAmount: null, currency: found.currency, status: "Preparing", failureCode: null, createdAt: at, expiresAt: new Date(Math.min(found.expiresAt.getTime(), at.getTime() + payMs)), confirmedAt: null, updatedAt: at,
    };
    const isOurs = await db.transaction(async (tx) => {
      if (open?.status === "AwaitingPayment" && !(await move(tx, at, open, "AwaitingPayment", "Cancelled", new Date(at.getTime() + hour)))) return false;
      await tx.run("delete from booking.later_extras where component_booking_id = $1 and status = 'Preparing' and created_at <= $2", [component.id, new Date(at.getTime() - leaseMs)]);
      return await tx.run(
        `insert into booking.later_extras (id, checkout_session_id, component_booking_id, request_key, payment_reference, browser_token_hash, return_to, services, amount, fee, currency, status, created_at, expires_at, due_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, 0, 0, $9, 'Preparing', $10, $11, $12, $10) on conflict do nothing`,
        [sale.id, checkout.id, component.id, key, sale.paymentReference, hashOf(details.browserToken), returnTo, JSON.stringify(wanted), sale.currency, at, sale.expiresAt, new Date(at.getTime() + leaseMs)]) > 0;
    });
    if (!isOurs) return refused(409, "flight_services_changing");
    // Nobody can pay for it before it is saved below. So whatever becomes of this request, trying again is safe: the supplier then drops the selection before.
    const forget = () => db.run("delete from booking.later_extras where id = $1 and status = 'Preparing'", [sale.id]);
    const letGo = async () => { if (await move(db, now(), sale, "Preparing", "Clearing", new Date(now().getTime() + leaseMs))) await clear(services, sale, reference); };
    try {
      const held = await later.select(reference, wanted.map(({ passengerIndex, serviceId, quantity }) => ({ passengerIndex, serviceId, quantity })));
      const sum = wanted.reduce((total, { amount, quantity }) => total + toCents(amount) * quantity, 0);
      if (held.currency !== sale.currency || toCents(held.total) !== sum + toCents(held.fee) || paymentIntentId(held.paymentSecret) === null) {
        console.error(JSON.stringify({ message: "supplier prepared another sale than was asked for", saleId: sale.id, sum: fromCents(sum), total: held.total, fee: held.fee, currency: held.currency }));
        await letGo();
        return refused(409, "flight_services_unavailable");
      }
      const isSaved = await db.run(
        `update booking.later_extras set status = 'AwaitingPayment', batch_id = $2, amount = $3, fee = $4, protected_details = $5, due_at = $6, updated_at = $7 where id = $1 and status = 'Preparing'`,
        [sale.id, held.batchId, held.total, held.fee, seal(payments.dataKeys[0], purpose, sale.paymentReference, { ...details, paymentSecret: held.paymentSecret } satisfies Details), new Date(now().getTime() + 5 * minute), now()]);
      return isSaved > 0 ? { paymentUrl: pageOf(services, details) } : refused(409, "flight_services_changing");
    } catch (error) {
      // Without an answer, it may have taken them, or still do so.
      if (error instanceof SupplierError && error.kind === "Unavailable") await letGo();
      else await forget();
      throw error;
    }
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    if (error.supplierCode === "44119") return refused(409, "flight_services_taken");
    return error.kind === "Unavailable" && error.supplierCode !== "54101" ? refused(502, "supplier_unavailable") : refused(409, "flight_services_unavailable");
  }
}
const ignoreSupplier = (error: unknown) => {
  if (!(error instanceof SupplierError)) throw error;
  logSupplierFailure(error);
};

/** Gives up a sale that nobody has paid for. The supplier is told too, but a payment that is never confirmed is never taken in any case. */
async function cancel(services: BookingServices, sale: Row, reference: string | null, note?: (tx: Db) => Promise<unknown>): Promise<boolean> {
  const now = services.now();
  if (sale.status === "Preparing") return await services.db.run("delete from booking.later_extras where id = $1 and status = 'Preparing'", [sale.id]) > 0;
  const isOurs = await services.db.transaction(async (tx) => {
    const isMoved = await move(tx, now, sale, "AwaitingPayment", "Clearing", new Date(now.getTime() + leaseMs));
    if (isMoved) await note?.(tx);
    return isMoved;
  });
  if (!isOurs) return false;
  await clear(services, sale, reference);
  return true;
}
/**
 * The supplier has one selection for a booking. Nobody can choose again until it has dropped this one, or it would drop theirs. A refusal is an answer too, but
 * silence is none: the supplier may still do it later. So it is asked again until the selection has run out by itself. Safe to repeat.
 */
async function clear(services: BookingServices, sale: Row, reference: string | null): Promise<void> {
  const { db, now } = services;
  const later = reference && now().getTime() < sale.expiresAt.getTime() + 15 * minute ? supplierOf(services) : undefined;
  try {
    await later?.select(reference!, null);
  } catch (error) {
    ignoreSupplier(error);
    if (error instanceof SupplierError && error.kind === "Unavailable") return void await lookAgain(db, sale, new Date(now().getTime() + 5 * minute));
  }
  // One that nobody could ever pay for leaves nothing to look after.
  if (sale.batchId === null) await db.run("delete from booking.later_extras where id = $1 and status = 'Clearing'", [sale.id]);
  else await move(db, now(), sale, "Clearing", "Cancelled", new Date(now().getTime() + hour));
}
/** The customer does not want to pay. One that is paid for already goes on as usual. */
export async function abandonLater(services: BookingServices, sale: Row): Promise<Row> {
  const status = sale.status === "AwaitingPayment" ? await paymentOf(services, sale) : null;
  if (status === "ActionRequired" || status === "Failed") {
    const checkout = (await loadCheckout(services.db, sale.checkoutId))!;
    await cancel(services, sale, componentOf(checkout, sale).providerBookingReference);
    return (await findRow(services.db, sale.id))!;
  }
  return completeLater(services, sale);
}

/** Has what was paid for sold. Called when the customer comes back from paying, and by the job for one who did not. Safe to repeat. */
export async function completeLater(services: BookingServices, sale: Row): Promise<Row> {
  const { db, now } = services;
  const current = async () => (await findRow(db, sale.id))!;
  if (sale.status !== "AwaitingPayment" || !isPaid(await paymentOf(services, sale))) return current();
  const checkout = (await loadCheckout(db, sale.checkoutId))!;
  const component = componentOf(checkout, sale);
  if (!isBooked(component.status)) {
    // Nobody confirms it, so its payment is let go. The job makes sure of that.
    await cancel(services, sale, component.providerBookingReference);
    return current();
  }
  if (await move(db, now(), sale, "AwaitingPayment", "Confirming", new Date(now().getTime() + leaseMs))) await sell(services, await current(), component);
  return current();
}

/** Refusals after which nothing was sold and the payment was let go. Any other leaves it open whether it was. */
const notSold = new Set(["44108", "44115", "54105"]);
async function sell(services: BookingServices, sale: Row, component: Component): Promise<void> {
  try {
    const answer = await supplierOf(services)!.confirm(component.providerBookingReference!, sale.batchId!);
    await settle(services, sale, answer);
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    if (notSold.has(error.supplierCode ?? "")) return finish(services, sale, { status: "failed", sold: [], charged: 0 }, error.supplierCode);
    // The supplier does not see the payment that we saw. Until it does, nothing is sold.
    await settle(services, sale, null);
  }
}

async function settle(services: BookingServices, sale: Row, answer: LaterSale | null): Promise<void> {
  const { db, now } = services;
  if (answer && ["sold", "partially_sold", "failed", "cancelled"].includes(answer.status)) return finish(services, sale, answer, answer.status);
  const waited = now().getTime() - sale.confirmedAt!.getTime();
  await db.transaction(async (tx) => {
    await lookAgain(tx, sale, new Date(now().getTime() + (waited < hour ? 5 * minute : waited < staffAfterMs ? 30 * minute : 6 * hour)));
    if (waited < staffAfterMs || sale.failureCode) return;
    // Staff hear of it once.
    await tx.run("update booking.later_extras set failure_code = 'not_decided' where id = $1", [sale.id]);
    await tell(tx, now(), sale, "later_extras_not_confirmed");
  });
}
const tell = (db: Db, now: Date, sale: Row, reason: string) => openCase(db, now, { scope: "later-extras", key: [sale.id], componentId: sale.componentId, category: "Extras", reason });

/** Writes down what was sold and what was not, once. */
async function finish(services: BookingServices, sale: Row, { status, sold, charged }: LaterSale, code: string | null): Promise<void> {
  const { db } = services;
  const isOver = status === "failed" || status === "cancelled";
  for (let attempt = 1; ; attempt++) {
    const now = services.now();
    const checkout = (await loadCheckout(db, sale.checkoutId))!;
    try {
      return await db.transaction(async (tx) => {
        if (!(await move(tx, now, sale, "Confirming", isOver ? "Failed" : "Sold", now, code))) return;
        // Of a part, the supplier says which. When it does not, staff find out.
        const isUnclear = status === "partially_sold" && sold === null;
        const wasSold = (service: SelectedService) => !isOver && (sold === null ? status === "sold" : sold.some((each) => each.serviceId === service.serviceId && each.passengerIndex === service.passengerIndex));
        const failed = sale.services.flatMap((service) => {
          const isDone = wasSold(service);
          const entry = recordLaterSale(checkout, sale, service, isUnclear ? "Waiting" : isDone ? "Confirmed" : "Failed", status, now);
          return isDone || isUnclear ? [] : [entry];
        });
        await saveCheckout(tx, checkout);
        if (failed.length > 0) await enqueueExtrasFailed(tx, now, checkout, sale.componentId, failed, false);
        const due = sale.services.filter(wasSold).reduce((sum, { amount, quantity }) => sum + toCents(amount) * quantity, 0);
        if (!isUnclear) await tx.run("update booking.later_extras set sold_amount = $2 where id = $1", [sale.id, fromCents(due)]);
        // The supplier's fee is its own to keep or not.
        if (isUnclear || (!isOver && charged !== null && (toCents(charged) < due || toCents(charged) > due + toCents(sale.fee)))) await tell(tx, now, sale, "later_extras_amount_differs");
      });
    } catch (error) {
      if (!(error instanceof StaleCheckout) || attempt === 5) throw error;
    }
  }
}

/** Money has to be taken for what was sold, and for nothing else. */
async function checkMoney(services: BookingServices, sale: Row): Promise<void> {
  const { db } = services;
  const now = services.now();
  const { status, received } = await readPaymentOf(services, sale).catch((error: unknown) => {
    ignoreSupplier(error);
    return { status: "OutcomeUnknown" as const, received: null };
  });
  const isRight = sale.status === "Sold" ? status === "Captured" : status === "Failed" || status === "ActionRequired";
  if (!isRight && now.getTime() - sale.updatedAt.getTime() < 3 * hour) return void await lookAgain(db, sale, new Date(now.getTime() + 15 * minute));
  await db.transaction(async (tx) => {
    await tx.run("update booking.later_extras set due_at = null, protected_details = null where id = $1", [sale.id]);
    if (!isRight) await tell(tx, now, sale, sale.status === "Sold" ? "later_extras_payment_not_taken" : "later_extras_payment_not_released");
    else if (sale.status === "Sold" && sale.soldAmount !== null) {
      const [due, most] = [toCents(sale.soldAmount), toCents(sale.soldAmount) + toCents(sale.fee)];
      if (received !== null ? toCents(received) < due || toCents(received) > most : most < toCents(sale.amount)) await tell(tx, now, sale, received === null ? "later_extras_amount_not_stated" : "later_extras_amount_differs");
    }
  });
}

async function followUp(services: BookingServices, sale: Row): Promise<void> {
  const now = services.now();
  if (sale.status === "Preparing") return void await cancel(services, sale, null);
  if (sale.status === "AwaitingPayment") {
    // Nobody can tell what became of its payment. It was never confirmed, so nothing was sold and nothing can be any more. The check of its money tells staff.
    if (now.getTime() >= sale.expiresAt.getTime() + 3 * hour && !isPaid(await paymentOf(services, sale).catch((error: unknown) => (ignoreSupplier(error), "OutcomeUnknown" as const)))) {
      return void await cancel(services, sale, componentOf((await loadCheckout(services.db, sale.checkoutId))!, sale).providerBookingReference);
    }
    const after = await completeLater(services, sale);
    if (after.status !== "AwaitingPayment") return;
    if (now.getTime() < sale.expiresAt.getTime() + 15 * minute) return void await lookAgain(services.db, sale, new Date(now.getTime() + 5 * minute));
    return void await abandonLater(services, after);
  }
  if (sale.status !== "Confirming" && sale.status !== "Clearing") return checkMoney(services, sale);
  const component = componentOf((await loadCheckout(services.db, sale.checkoutId))!, sale);
  if (sale.status === "Clearing") return clear(services, sale, component.providerBookingReference);
  const found = await supplierOf(services)!.look(component.providerBookingReference!, sale.batchId!);
  // It never began. The supplier sells it once at most, however often it is asked.
  return found?.status === "pending" && isBooked(component.status) ? sell(services, sale, component) : settle(services, sale, found);
}

/** Looks after sales whose customer or supplier never came back, and after their payments. */
export async function followUpLaterExtras(services: BookingServices): Promise<void> {
  // Each is claimed when its turn comes. Of a whole batch, a slow run could lose the last ones to another run, and then let go of what was chosen since.
  for (let i = 0; i < 25; i++) {
    const now = services.now();
    const sale = await services.db.one<Row>(
      `update booking.later_extras set due_at = $2 where id in (select id from booking.later_extras where due_at <= $1 order by due_at limit 1 for update skip locked) returning ${columns}`,
      [now, new Date(now.getTime() + leaseMs)]);
    if (!sale) return;
    try {
      await followUp(services, sale);
    } catch (error) {
      if (error instanceof SupplierError) logSupplierFailure(error);
      else console.error(JSON.stringify({ message: "later extras could not be followed up", saleId: sale.id, error: String(error) }));
    }
  }
}
