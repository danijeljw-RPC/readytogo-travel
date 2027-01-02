import type { Db } from "../lib/db.ts";
import { uuidv7 } from "../lib/ids.ts";
import { fromCents, toCents } from "../lib/money.ts";
import { openCase } from "./cases.ts";
import { addOnsOf, type SelectedService } from "../search/facts.ts";
import { type Checkout, type Component, currentRevision, type ExtraRefund, type ExtraSale, type ExtraStatus, hasPaid, isPaidWithBooking, lastPayment, leftForExtras, refundableLeft } from "./checkout.ts";

// Seats and bags that were paid for. A confirmed flight says nothing about them, so each has a state and a refund of its own.
// We never send money back from here: a refund is what staff have to see to, once.

/** One seat or bag as a booking at the supplier has it. */
export interface BookedService {
  /** Our IDs of what it can be. Empty when the supplier says too little of it. */
  extraIds: string[];
  passengerIndex: number; category: string; name: string; seat: string | null; origin: string | null; destination: string | null; quantity: number;
  status: ExtraStatus;
  /** In the supplier's words. */
  supplierStatus: string;
}

/** How long the supplier may take before staff ask it. */
const waitMs = 24 * 60 * 60_000;
const casesCategory = "Extras";

const began = (status: Component["status"]): boolean => ["BookingPending", "Confirmed", "Completed", "RequiresSupport"].includes(status);

/** Called with every save of a checkout: writes down what was sold as soon as the booking is sent to the supplier with its payment. */
export function sellExtras(checkout: Checkout, now: Date): void {
  const payment = lastPayment(checkout);
  if (!payment?.isCollected || !hasPaid(payment)) return;
  for (const component of checkout.components) {
    const facts = currentRevision(checkout).components.find(({ offerId }) => offerId === component.offerId)?.facts;
    if (!began(component.status) || !facts) continue;
    // Whoever travels first stands for the whole stay.
    const guest = checkout.travellers.find(({ offerId, isLead }) => offerId === component.offerId && isLead) ?? checkout.travellers.find(({ offerId }) => offerId === component.offerId);
    const sold: readonly SelectedService[] = facts.product === "Flight" ? facts.services ?? [] : !guest ? [] : addOnsOf(facts).map(({ kind, value, currency, amount, esim }) => ({
      travellerId: guest.travellerId, passengerIndex: 0, extraId: kind, serviceId: kind, quantity: 1, category: kind, name: esim ? `${esim.country} ${esim.name}` : `${currency} ${value}`,
      seat: null, amount, origin: null, destination: null,
    }));
    for (const service of sold) {
      const requestKey = `${component.id}:${service.travellerId}:${service.extraId}`;
      if (service.passengerIndex === undefined || checkout.extraSales.some((sale) => sale.requestKey === requestKey)) continue;
      const { travellerId, passengerIndex, extraId, category, name, seat, origin, destination, quantity } = service;
      const id = uuidv7(now);
      checkout.extraSales.push({
        id, componentBookingId: component.id, requestKey, paymentReference: payment.providerPaymentReference, travellerId, passengerIndex, extraId, category, name, seat, origin, destination, quantity,
        amount: fromCents(toCents(service.amount) * quantity), currency: payment.currency, status: "Waiting", createdAt: now.toISOString(), updatedAt: now.toISOString(),
      });
      addEvent(checkout, id, "Waiting", null, "customer", now);
    }
  }
}

/** Writes down what became of something that was bought after ticketing. For what was not sold no money was taken, so nothing is owed. */
export function recordLaterSale(checkout: Checkout, { id: laterId, componentId, paymentReference, currency }: { id: string; componentId: string; paymentReference: string; currency: string }, service: SelectedService, status: ExtraStatus, supplierStatus: string, now: Date): ExtraSale {
  const { travellerId, extraId, category, name, seat, origin, destination, quantity } = service;
  const sale: ExtraSale = {
    id: uuidv7(now), componentBookingId: componentId, requestKey: `${laterId}:${travellerId}:${extraId}`, paymentReference, travellerId, passengerIndex: service.passengerIndex!, extraId, category, name, seat, origin, destination, quantity,
    amount: fromCents(toCents(service.amount) * quantity), currency, status, createdAt: now.toISOString(), updatedAt: now.toISOString(),
  };
  checkout.extraSales.push(sale);
  addEvent(checkout, sale.id, status, supplierStatus, "supplier", now);
  return sale;
}
/** What was bought later has its own payment, so the refund of a cancelled booking does not cover it. Returns whether something new is owed. */
export function oweLaterExtras(checkout: Checkout, now: Date): string[] {
  const owed = checkout.extraSales.filter((sale) => sale.status === "Confirmed" && sale.amount > 0 && !isPaidWithBooking(checkout, sale)
    && checkout.components.find(({ id }) => id === sale.componentBookingId)?.status === "Cancelled" && !checkout.extraRefunds.some(({ extraSaleId }) => extraSaleId === sale.id));
  // Nobody knows yet what the airline gives back.
  for (const sale of owed) checkout.extraRefunds.push({ id: uuidv7(now), extraSaleId: sale.id, amount: null, currency: sale.currency, createdAt: now.toISOString(), withdrawnAt: null, paidAmount: null, paidBy: null, paidAt: null });
  return [...new Set(owed.map(({ componentBookingId }) => componentBookingId))];
}

const addEvent = (checkout: Checkout, extraSaleId: string, status: ExtraStatus, supplierStatus: string | null, actor: string, now: Date) =>
  checkout.extraEvents.push({ id: uuidv7(now), extraSaleId, status, supplierStatus, actor, createdAt: now.toISOString() });

/** A stay has at most one of each. The supplier has other names for them. */
const isAddOn = (category: string): boolean => category === "esim" || category === "ride";
type Look = Pick<BookedService, "passengerIndex" | "category" | "name" | "seat" | "origin" | "destination">;
const looksLike = (sale: ExtraSale, other: Look): boolean => sale.passengerIndex === other.passengerIndex && sale.category === other.category
  && (sale.seat === null ? isAddOn(sale.category) || sale.name === other.name : sale.seat === other.seat) && sale.origin === other.origin && sale.destination === other.destination;
const isExactly = (sale: ExtraSale, service: BookedService): boolean => sale.passengerIndex === service.passengerIndex && service.extraIds.includes(sale.extraId);
const quantityOf = (all: readonly { quantity: number }[]): number => all.reduce((sum, { quantity }) => sum + quantity, 0);

interface Stand { status: ExtraStatus; supplierStatus: string | null; /** One of some that cannot be told apart was not delivered. */ isUnclear: boolean }
/** How one stands among everything that the supplier lists. It can be there more than once, such as after a second attempt. */
function stateOf(sale: ExtraSale, sales: readonly ExtraSale[], services: readonly BookedService[]): Stand {
  const isNamed = (one: ExtraSale) => services.some((service) => isExactly(one, service));
  const own = services.filter((service) => (isNamed(sale) ? isExactly(sale, service) : looksLike(sale, service) && !sales.some((other) => isExactly(other, service))));
  // Two bags of another weight can have the same name. When nothing tells them apart, one answer must not count for both.
  const alike = isNamed(sale) ? [sale] : sales.filter((other) => other === sale || (other.status !== "Failed" && looksLike(sale, other) && !isNamed(other)));
  const of = (status: ExtraStatus) => own.filter((service) => service.status === status);
  const [confirmed, failed] = [of("Confirmed"), of("Failed")];
  if (quantityOf(confirmed) >= quantityOf(alike)) return { status: "Confirmed", supplierStatus: confirmed[0]!.supplierStatus, isUnclear: false };
  // With only some of them there, staff find out what is owed.
  if (own.length > 0 && failed.length === own.length && (alike.length === 1 || quantityOf(failed) >= quantityOf(alike))) return { status: "Failed", supplierStatus: own.at(-1)!.supplierStatus, isUnclear: false };
  return { status: "Waiting", supplierStatus: confirmed.length > 0 ? "partly confirmed" : of("Waiting")[0]?.supplierStatus ?? null, isUnclear: alike.length > 1 && failed.length > 0 };
}

export interface ExtraNews { failed: ExtraSale[]; recovered: ExtraSale[]; late: ExtraSale[] }

/** Takes over what the supplier says about the seats and bags of a booking that stands. Null when it says nothing. */
export function applyExtras(checkout: Checkout, componentId: string, services: readonly BookedService[] | null, now: Date): ExtraNews {
  const news: ExtraNews = { failed: [], recovered: [], late: [] };
  const sales = checkout.extraSales.filter((sale) => sale.componentBookingId === componentId);
  for (const sale of sales) {
    const { status, supplierStatus, isUnclear } = services ? stateOf(sale, sales, services) : { status: sale.status, supplierStatus: null, isUnclear: false };
    // Silence takes nothing back: not what was confirmed, nor what staff or the supplier said had failed.
    // One that failed and was then bought again is not there twice.
    const isBoughtAgain = sale.status === "Failed" && checkout.extraSales.some((other) => other !== sale && other.status === "Confirmed" && other.createdAt > sale.createdAt && services?.some((service) => looksLike(sale, service) && looksLike(other, service)));
    if (status !== sale.status && status !== "Waiting" && !isBoughtAgain) change(checkout, sale, status, supplierStatus, "supplier", now, news);
    if ((isUnclear && sale.status !== "Failed") || (sale.status === "Waiting" && now.getTime() - Date.parse(sale.createdAt) >= waitMs)) news.late.push(sale);
  }
  return news;
}

function change(checkout: Checkout, sale: ExtraSale, status: ExtraStatus, supplierStatus: string | null, actor: string, now: Date, news: ExtraNews): void {
  const before = sale.status;
  sale.status = status;
  sale.updatedAt = now.toISOString();
  addEvent(checkout, sale.id, status, supplierStatus, actor, now);
  const known = checkout.extraRefunds.find(({ extraSaleId }) => extraSaleId === sale.id);
  if (status === "Confirmed") {
    if (before !== "Failed") return;
    if (known && !known.paidAt) known.withdrawnAt = now.toISOString();
    news.recovered.push(sale);
    return;
  }
  news.failed.push(sale);
  if (sale.amount === 0 || known?.paidAt) return;
  // The refund of a whole booking may have it already, unless it was paid for later.
  const left = isPaidWithBooking(checkout, sale) ? leftForExtras(checkout, sale.componentBookingId) : sale.amount;
  if (left === 0) return;
  // Of one that the airline had confirmed, nobody knows yet what it gives back.
  const amount = before === "Confirmed" ? null : Math.min(sale.amount, left);
  if (known) Object.assign(known, { amount, withdrawnAt: null });
  else checkout.extraRefunds.push({ id: uuidv7(now), extraSaleId: sale.id, amount, currency: sale.currency, createdAt: now.toISOString(), withdrawnAt: null, paidAmount: null, paidBy: null, paidAt: null });
}

/** Opens what staff have to see to, once for each time that it happens. */
export async function openExtraCases(tx: Db, now: Date, componentId: string, { failed, recovered, late }: ExtraNews): Promise<void> {
  const open = (sale: ExtraSale, reason: string) => openCase(tx, now, { scope: "extra", key: [sale.id], componentId, category: casesCategory, reason });
  for (const sale of failed) await open(sale, "extra_not_delivered");
  for (const sale of recovered) await open(sale, "extra_confirmed_after_it_failed");
  for (const sale of late) {
    // Staff hear of it once, however often it is checked again.
    if (!(await tx.one("select 1 from booking.extra_sale_events where extra_sale_id = $1 and actor = 'reminder'", [sale.id]))) {
      await open(sale, "extra_not_confirmed");
      await tx.run("insert into booking.extra_sale_events (id, extra_sale_id, status, actor, created_at) values ($1, $2, $3, 'reminder', $4)", [uuidv7(now), sale.id, sale.status, now]);
    }
  }
}

export const isWaitingForExtras = (checkout: Checkout, componentId: string): boolean => checkout.extraSales.some((sale) => sale.componentBookingId === componentId && sale.status === "Waiting");

/** When staff are to hear of the next one that still waits. Null when they know of all of them. */
export const nextExtraDeadline = (checkout: Checkout, componentId: string, now: Date): Date | null => {
  const deadlines = checkout.extraSales.filter((sale) => sale.componentBookingId === componentId && sale.status === "Waiting").map(({ createdAt }) => Date.parse(createdAt) + waitMs).filter((at) => at > now.getTime());
  return deadlines.length === 0 ? null : new Date(Math.min(...deadlines));
};

/** Staff have learned that it was not delivered. Returns the code of what stopped it, or null. */
export function recordExtraFailed(checkout: Checkout, saleId: string, staffSubject: string, now: Date): string | null {
  const sale = checkout.extraSales.find(({ id }) => id === saleId);
  if (!sale || sale.status !== "Waiting") return "extra_not_waiting";
  change(checkout, sale, "Failed", null, staffSubject, now, { failed: [], recovered: [], late: [] });
  return null;
}

/** Records money that was already sent back for one of them. It never moves any. */
export function recordExtraRefundPaid(checkout: Checkout, saleId: string, amount: number, paidBy: string, now: Date): string | null {
  const sale = checkout.extraSales.find(({ id }) => id === saleId);
  const refund = sale && checkout.extraRefunds.find((each) => each.extraSaleId === sale.id);
  if (!refund || refund.withdrawnAt) return "refund_not_owed";
  if (refund.paidAt) return "refund_already_paid";
  // Nothing may have come back of something that the airline had confirmed.
  const isEnough = amount > 0 || (amount === 0 && refund.amount === null);
  const most = isPaidWithBooking(checkout, sale) ? Math.min(toCents(sale.amount), toCents(refundableLeft(checkout, sale.componentBookingId))) : toCents(sale.amount);
  if (!isEnough || fromCents(toCents(amount)) !== amount || toCents(amount) > most) return "refund_amount_invalid";
  Object.assign(refund, { paidAmount: amount, paidBy, paidAt: now.toISOString() });
  return null;
}

/** As customers and staff see them. A refund that is withdrawn is none. */
export const extraSalesOf = (checkout: Checkout, componentId: string) => checkout.extraSales.filter((sale) => sale.componentBookingId === componentId)
  .map(({ id, travellerId, category, name, seat, origin, destination, quantity, amount, currency, status }) => ({
    id, travellerId, category, name, seat, origin, destination, quantity, amount, currency, status, refund: refundOfExtra(checkout.extraRefunds.find(({ extraSaleId }) => extraSaleId === id)),
  }));
const refundOfExtra = (refund: ExtraRefund | undefined) => !refund || refund.withdrawnAt ? null
  : { amount: refund.amount, currency: refund.currency, createdAt: refund.createdAt, paidAmount: refund.paidAmount, paidAt: refund.paidAt };
