import { type SupplierCall, SupplierError } from "./http.ts";

// Customers pay Nuitée directly, with the card that they enter in its payment form. Nothing may be paid from our own card, wallet or credit line.
// Every request that could book, hold or charge passes here on its way out, so that a mistake elsewhere cannot spend our money.

/** The only way to pay for a booking: the payment that the customer made in the form. Without one, the request is refused below. */
export const customerPayment = (transactionId: string | null) => ({ method: "TRANSACTION_ID" as const, transactionId: transactionId ?? "" });

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isHeldForCustomer = (body: unknown): boolean => isObject(body) && body["usePaymentSdk"] === true && !mentionsPayment(body);
const isPaidByCustomer = (body: unknown): boolean => {
  if (!isObject(body) || !isObject(body["payment"])) return false;
  const { payment, ...rest } = body;
  const { method, transactionId, ...others } = payment as Record<string, unknown>;
  return method === "TRANSACTION_ID" && typeof transactionId === "string" && transactionId.trim() !== "" && Object.keys(others).length === 0 && !mentionsPayment(rest);
};
/** Anything that says how to pay, however deep. Whether to use the payment form is checked by itself. */
const mentionsPayment = (value: unknown): boolean => Array.isArray(value) ? value.some(mentionsPayment)
  : isObject(value) && Object.entries(value).some(([name, inner]) => (name !== "usePaymentSdk" && /payment|billing|card|credit|wallet|protection/i.test(name)) || mentionsPayment(inner));
const saysOnlyRemarks = (body: unknown): boolean => isObject(body) && Object.keys(body).join() === "guests" && Array.isArray(body["guests"]) && body["guests"].length > 0
  && body["guests"].every((guest) => isObject(guest) && Object.keys(guest).sort().join() === "occupancyNumber,remarks" && Number.isInteger(guest["occupancyNumber"]) && typeof guest["remarks"] === "string");
const isName = (value: unknown, others: string): boolean => isObject(value) && Object.keys(value).sort().join() === `firstName,lastName${others}` && typeof value["firstName"] === "string" && typeof value["lastName"] === "string";
/** Of the person who booked, of the guests, or both. No address or number goes along, because those would be changed too. */
const saysOnlyNames = (body: unknown): boolean => {
  if (!isObject(body)) return false;
  const { holder, guests, ...others } = body;
  return Object.keys(others).length === 0 && (holder !== undefined || guests !== undefined) && (holder === undefined || isName(holder, ""))
    && (guests === undefined || (Array.isArray(guests) && guests.length > 0 && guests.every((guest) => isName(guest, ",occupancyNumber") && Number.isInteger((guest as Record<string, unknown>)["occupancyNumber"]))));
};
const saysNothing = (body: unknown): boolean => body === undefined || (isObject(body) && Object.keys(body).length === 0);

/** What may be sent, and what it has to look like. An address that is not here is refused. */
const allowed: [method: SupplierCall["method"], path: RegExp, isFine: (body: unknown) => boolean][] = [
  ["POST", /^(hotels\/rates|flights\/rates(\/matrix)?)$/, (body) => !mentionsPayment(body)],
  // Asks for the times of an experience and their prices. Nothing is held.
  ["POST", /^experiences\/tours\/\d+\/booking-options$/, (body) => isObject(body) && Object.keys(body).sort().join() === "currency,date,language,participants" && !mentionsPayment(body)],
  // Asks about a price. Nothing is held.
  ["POST", /^flights\/verify$/, (body) => isObject(body) && Object.keys(body).join() === "offerId"],
  ["POST", /^(rates\/prebook|flights\/prebooks|experiences\/tours\/\d+\/prebooks)$/, isHeldForCustomer],
  // Makes a new payment for the customer, in the same form as the prebook. The server never asks for another way to pay.
  ["POST", /^flights\/prebooks\/[^/?]+\/services$/, (body) => isObject(body) && Object.keys(body).join() === "selectedServices" && !mentionsPayment(body)],
  // After ticketing. Selecting makes a payment for the customer, or is refused by the code that reads the answer. Only a selection whose payment the customer made is confirmed.
  ["POST", /^flights\/bookings\/[^/?]+\/services$/, (body) => isObject(body) && Object.keys(body).join() === "selectedServices" && !mentionsPayment(body)],
  ["POST", /^flights\/bookings\/[^/?]+\/services\/confirm$/, (body) => isObject(body) && Object.keys(body).join() === "batchId" && typeof body["batchId"] === "string"],
  ["POST", /^(rates\/book|flights\/bookings\/)$/, isPaidByCustomer],
  // Who pays is written beside the payment here, and may say nothing else.
  ["POST", /^experiences\/bookings$/, (body) => {
    if (!isObject(body)) return false;
    const { billing, ...rest } = body;
    return isPaidByCustomer(rest) && isObject(billing) && Object.keys(billing).sort().join() === "email,firstName,lastName,phoneNumber";
  }],
  // Cancelling gives money back to whoever paid.
  ["POST", /^experiences\/bookings\/[^/?]+\/cancel$/, saysNothing],
  ["PUT", /^bookings\/[^/?]+$/, saysNothing],
  ["POST", /^flights\/bookings\/[^/?]+\/cancellations$/, saysNothing],
  // Remarks for the hotel, or names that the customer corrected. Never both at once.
  ["PUT", /^bookings\/[^/?]+\/amend$/, (body) => saysOnlyRemarks(body) || saysOnlyNames(body)],
];

/**
 * What may be read from Nuitée's catalogue. Some of its addresses cost us money for each request, such as the price index, so a new one has to be added here
 * by somebody who has looked at the price. Of these, only the search for places costs something.
 */
const readable = [/^addons\/esimply\/packages\/[A-Z]{2}$/, /^data\/(hotel|reviews|places)\?/, /^data\/hotels\?(hotelIds|placeId)=/, /^data\/flights\/airports\//, /^experiences\/tours\?/, /^experiences\/tours\/\d+(\/availability)?\?/, /^experiences\/bookings\/[^/?]+(\/cancel-preview)?$/, /^flights\/(bookings|prebooks)\/[^/?]+$/, /^flights\/bookings\/[^/?]+\/cancellations$/, /^flights\/bookings\/[^/?]+\/services(\?forceRefresh=true)?$/];
/** Stops a read that could be charged to us and that nobody has approved. */
export function requireApprovedRead(provider: string, operation: string, path: string): void {
  if (!readable.some((address) => address.test(path))) throw new SupplierError(provider, operation, "Rejected", null, "read_not_approved");
}

/** Stops a request that the customer's own payment would not cover. It has not been sent, so nothing was booked or charged. */
export function requireCustomerFunded(provider: string, operation: string, method: SupplierCall["method"], path: string, body: unknown): void {
  if (method === "GET" || allowed.some(([verb, address, isFine]) => verb === method && address.test(path) && isFine(body))) return;
  throw new SupplierError(provider, operation, "Rejected", null, "payment_not_allowed");
}
