import type { Services } from "../lib/api.ts";
import { parseBinding } from "../search/offers.ts";
import { hasFeature, markets, sellingNow } from "../search/selling.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import { type Checkout, type Component, hasPaid, lastPayment } from "./checkout.ts";
import { isBooked } from "./customer-messages.ts";
import { readArrivalNotes } from "./hotel-events.ts";

type ArrivalServices = Pick<Services, "db" | "suppliers" | "payments">;

/** What a guest takes to a hotel. Nothing of it is shown once the stay is cancelled. */
export async function arrivalOf(services: ArrivalServices, checkout: Checkout, component: Component) {
  const isStanding = component.product === "Hotel" && isBooked(component.status);
  const latest = checkout.trips.find(({ componentId }) => componentId === component.id)?.latest;
  return {
    confirmationNumber: (isStanding && latest?.hotelConfirmation) || null,
    notes: isStanding ? await readArrivalNotes(services.db, services.payments.dataKeys, component.id) : null,
    hasReceipt: await hasReceipt(services, checkout, component),
  };
}

/** Nuitée writes the receipt for what it charged, once staff have switched that on. */
async function hasReceipt({ db, suppliers }: ArrivalServices, checkout: Checkout, { product, status, providerBinding, providerBookingReference }: Component): Promise<boolean> {
  const payment = lastPayment(checkout);
  if (!suppliers.liteApi || product !== "Hotel" || !isBooked(status) || !providerBookingReference || parseBinding(providerBinding)?.provider !== LITEAPI) return false;
  if (!payment?.isCollected || !hasPaid(payment) || payment.amount <= 0) return false;
  const selling = await sellingNow(db, suppliers);
  return markets.some((market) => hasFeature(selling, "Receipts", LITEAPI, market));
}

/** The receipt as a PDF, or null when there is none. */
export const receiptOf = async (services: ArrivalServices, checkout: Checkout, component: Component): Promise<Uint8Array | null> =>
  (await hasReceipt(services, checkout, component) ? services.suppliers.liteApi!.getInvoice(component.providerBookingReference!) : null);
