import { Hono } from "hono";
import { type AppEnv, type Ctx, idempotencyKey, pathId, readBody, requireRole, requireUser, signedIn } from "../lib/api.ts";
import { isUuid } from "../lib/ids.ts";
import { pointsOptions } from "../rewards/checkout-points.ts";
import { Problem } from "../lib/problem.ts";
import { wordsFor } from "../lib/words.ts";
import { SupplierError } from "../suppliers/http.ts";
import { arrivalOf, receiptOf } from "./arrival.ts";
import { type Checkout, type Component, currentRevision } from "./checkout.ts";
import { acceptanceBody, cancellationBody, type CheckoutResult, couponBody, createBody, emptyBody, stayChangeQuery, failure, pointsBody, reminderBody, returnBody, toResponse, worded } from "./contracts.ts";
import { setDeadlineReminder } from "./deadline-reminders.ts";
import { bookedHotel, bookedHotelId, stayOf } from "./hotel-details.ts";
import { extrasBody } from "./extras.ts";
import { addOnsBody, offeredAddOns, shownAddOns } from "./hotel-addons.ts";
import { changeServices, offeredExtras } from "./flight-services.ts";
import { askHotel, shownRequests, stayRequestBody, withdrawRequest } from "./stay-requests.ts";
import { marketForChanges, shownChange, stayDatesOf, whyNot } from "./stay-changes.ts";
import { occupanciesOf } from "../search/occupancy.ts";
import { findRooms } from "../search/routes.ts";
import { changeName, guestNameBody, shownNames } from "./guest-names.ts";
import { askAirline, flightRequestBody, shownFlightRequests, withdrawFlightRequest } from "./flight-requests.ts";
import { chooseLater, laterExtrasBody, offeredLater } from "./later-extras.ts";
import { paymentBody } from "./party.ts";
import { deskContactBody, keepDeskContact, shownServiceDesk } from "./service-desk.ts";
import { emailItinerary, ticketOf } from "./tickets.ts";
import * as service from "./service.ts";
import { programmesFor } from "../loyalty/eligibility.ts";
import { choicesOf } from "../loyalty/memberships.ts";
import { listProblemCases } from "./cases.ts";
import { parseBinding } from "../search/offers.ts";
import { isBooked } from "./customer-messages.ts";
import { readMessages } from "./organiser-messages.ts";
import { logSupplierFailure, supplierCheckout } from "./suppliers.ts";
import { findBookings, getBooking, getHistory } from "./views.ts";

const titles: Record<string, string> = {
  checkout_not_found: "Checkout not found",
  itinerary_not_available: "Itinerary not available",
  coupon_not_found: "Coupon not found",
  booking_capability_unavailable: "Booking capability unavailable",
  price_acceptance_required: "Price acceptance required",
  idempotency_conflict: "Idempotency conflict",
};
const problem = (c: Ctx, { status, value, errorCode, retryAfterSeconds }: CheckoutResult) => {
  const code = errorCode ?? "request_failed";
  return new Problem(status, code, titles[code] ?? "Checkout request could not be completed", {
    ...(value ? { checkout: worded(value, c.req.raw.headers) } : {}), ...(retryAfterSeconds === null ? {} : { retryAfterSeconds }),
  });
};

const respond = (c: Ctx, result: CheckoutResult): Response => {
  if (result.errorCode !== null || !result.value) throw problem(c, result);
  return c.json(worded(result.value, c.req.raw.headers), result.status as 200, result.status === 201 ? { location: `/api/v1/checkouts/${result.value.id}` } : {});
};

async function owned(c: Ctx): Promise<Checkout> {
  const checkout = await service.findOwned(c.get("services"), signedIn(c).subject, pathId(c, "checkoutId"));
  if (!checkout) throw problem(c, failure(404, "checkout_not_found"));
  return checkout;
}

async function ownedComponent(c: Ctx): Promise<{ checkout: Checkout; component: Component }> {
  const componentId = pathId(c, "componentId");
  const checkout = await service.findOwned(c.get("services"), signedIn(c).subject, pathId(c, "checkoutId"));
  const component = checkout?.components.find((item) => item.id === componentId);
  if (!checkout || !component) throw problem(c, failure(404, "booking_not_found"));
  return { checkout, component };
}

export const checkoutRoutes = new Hono<AppEnv>()
  .use(requireUser)
  .post("/", async (c) => {
    const key = idempotencyKey(c);
    return respond(c, await service.create(c.get("services"), signedIn(c).subject, await readBody(c, createBody), key));
  })
  .get("/", async (c) => {
    const tripId = c.req.query("tripId") ?? "";
    if (!isUuid(tripId)) throw new Problem(400, "trip_id_required", "Trip ID required");
    return c.json((await service.listOwned(c.get("services"), signedIn(c).subject, tripId)).map((checkout) => worded(toResponse(checkout), c.req.raw.headers)));
  })
  .get("/:checkoutId", async (c) => c.json(worded(toResponse(await owned(c)), c.req.raw.headers)))
  .get("/:checkoutId/history", async (c) => c.json(await getHistory(c.get("services").db, await owned(c))))
  .post("/:checkoutId/acceptance", async (c) => {
    const [key, body] = [idempotencyKey(c), await readBody(c, acceptanceBody)];
    return respond(c, await service.accept(c.get("services"), await owned(c), body, key));
  })
  .put("/:checkoutId/coupon", async (c) => {
    const [key, body] = [idempotencyKey(c), await readBody(c, couponBody)];
    return respond(c, await service.changeCoupon(c.get("services"), await owned(c), body.code, key));
  })
  .get("/:checkoutId/points", async (c) => c.json(await pointsOptions(c.get("services"), await owned(c))))
  .put("/:checkoutId/points", async (c) => {
    const [key, body] = [idempotencyKey(c), await readBody(c, pointsBody)];
    return respond(c, await service.changePoints(c.get("services"), await owned(c), body.points, key));
  })
  .get("/:checkoutId/extras", async (c) => {
    const checkout = await owned(c);
    try {
      return c.json(await offeredExtras(c.get("services"), checkout), 200, { "cache-control": "private, no-store" });
    } catch (error) {
      if (!(error instanceof SupplierError)) throw error;
      logSupplierFailure(error);
      throw problem(c, failure(502, "supplier_unavailable"));
    }
  })
  .put("/:checkoutId/extras", async (c) => {
    const [key, { revisionNumber, extras }] = [idempotencyKey(c), await readBody(c, extrasBody)];
    return respond(c, await changeServices(c.get("services"), await owned(c), revisionNumber, extras, key));
  })
  .get("/:checkoutId/add-ons", async (c) => {
    const checkout = await owned(c);
    try {
      return c.json(await offeredAddOns(c.get("services"), checkout), 200, { "cache-control": "private, no-store" });
    } catch (error) {
      if (!(error instanceof SupplierError)) throw error;
      logSupplierFailure(error);
      throw problem(c, failure(502, "supplier_unavailable"));
    }
  })
  .put("/:checkoutId/add-ons", async (c) => {
    const [key, { revisionNumber, ...choice }] = [idempotencyKey(c), await readBody(c, addOnsBody)];
    return respond(c, await service.changeStayAddOns(c.get("services"), await owned(c), revisionNumber, choice, key));
  })
  .post("/:checkoutId/payment-session", async (c) => {
    const [key, body] = [idempotencyKey(c), await readBody(c, paymentBody)];
    return respond(c, await service.openPayment(c.get("services"), await owned(c), body, key));
  })
  .post("/:checkoutId/payment-return", async (c) => {
    const [key, body] = [idempotencyKey(c), await readBody(c, returnBody)];
    return respond(c, await service.returnPayment(c.get("services"), await owned(c), body.completionReference, key));
  })
  .post("/:checkoutId/book", async (c) => {
    const key = idempotencyKey(c);
    await readBody(c, emptyBody);
    return respond(c, await service.book(c.get("services"), await owned(c), key));
  })
  .post("/:checkoutId/recover", async (c) => {
    await readBody(c, emptyBody);
    return respond(c, await service.recover(c.get("services"), await owned(c)));
  })
  .get("/:checkoutId/components/:componentId/hotel", async (c) => {
    const { checkout, component } = await ownedComponent(c);
    try {
      const hotel = await bookedHotel(c.get("services").suppliers, stayOf(component), wordsFor(c.req.raw.headers, checkout.customerLocale));
      if (!hotel) throw new Problem(404, "hotel_details_not_found", "Hotel details not found");
      return c.json(hotel);
    } catch (error) {
      if (!(error instanceof SupplierError)) throw error;
      logSupplierFailure(error);
      throw problem(c, failure(502, "supplier_unavailable"));
    }
  })
  .get("/:checkoutId/components/:componentId/arrival", async (c) => {
    const { checkout, component } = await ownedComponent(c);
    return c.json(await arrivalOf(c.get("services"), checkout, component), 200, { "cache-control": "private, no-store" });
  })
  .get("/:checkoutId/components/:componentId/messages", async (c) => {
    const { component } = await ownedComponent(c);
    const { db, payments } = c.get("services");
    return c.json({ messages: component.product === "Experience" ? await readMessages(db, payments.dataKeys, component.id) : [] }, 200, { "cache-control": "private, no-store" });
  })
  .get("/:checkoutId/components/:componentId/voucher", async (c) => {
    const { component } = await ownedComponent(c);
    if (component.product !== "Experience" || !isBooked(component.status) || !component.providerBookingReference) throw new Problem(404, "voucher_not_available", "Voucher not available");
    const { suppliers } = c.get("services");
    try {
      const voucher = await supplierCheckout(suppliers, parseBinding(component.providerBinding)?.provider ?? "").voucher?.(component.providerBookingReference);
      if (!voucher) throw new Problem(404, "voucher_not_available", "Voucher not available");
      return c.json(voucher, 200, { "cache-control": "private, no-store" });
    } catch (error) {
      if (!(error instanceof SupplierError)) throw error;
      logSupplierFailure(error);
      throw problem(c, failure(502, "supplier_unavailable"));
    }
  })
  .get("/:checkoutId/components/:componentId/ticket", async (c) => {
    const { checkout, component } = await ownedComponent(c);
    return c.json(await ticketOf(c.get("services"), checkout, component), 200, { "cache-control": "private, no-store" });
  })
  .post("/:checkoutId/components/:componentId/ticket/email", async (c) => {
    idempotencyKey(c);
    const { checkout, component } = await ownedComponent(c);
    if (!await emailItinerary(c.get("services"), checkout, component)) throw problem(c, failure(409, "itinerary_not_available"));
    return c.body(null, 204);
  })
  .get("/:checkoutId/components/:componentId/add-ons", async (c) => {
    const { checkout, component } = await ownedComponent(c);
    return c.json(await shownAddOns(c.get("services"), checkout, component), 200, { "cache-control": "private, no-store" });
  })
  .get("/:checkoutId/components/:componentId/requests", async (c) => {
    const { checkout, component } = await ownedComponent(c);
    return c.json(await shownRequests(c.get("services"), checkout, component), 200, { "cache-control": "private, no-store" });
  })
  .post("/:checkoutId/components/:componentId/requests", async (c) => {
    const [key, body] = [idempotencyKey(c), await readBody(c, stayRequestBody)];
    const { checkout, component } = await ownedComponent(c);
    const refused = await askHotel(c.get("services"), checkout, component, body, key);
    if (refused) throw problem(c, failure(refused === "stay_request_invalid" ? 400 : 409, refused));
    return c.json(await shownRequests(c.get("services"), checkout, component), 200, { "cache-control": "private, no-store" });
  })
  .delete("/:checkoutId/components/:componentId/requests/:requestId", async (c) => {
    const { checkout, component } = await ownedComponent(c);
    if (!await withdrawRequest(c.get("services"), component, pathId(c, "requestId"))) throw problem(c, failure(409, "stay_request_not_possible"));
    return c.json(await shownRequests(c.get("services"), checkout, component), 200, { "cache-control": "private, no-store" });
  })
  .get("/:checkoutId/components/:componentId/extras", async (c) => {
    const { checkout, component } = await ownedComponent(c);
    try {
      return c.json(await offeredLater(c.get("services"), checkout, component), 200, { "cache-control": "private, no-store" });
    } catch (error) {
      if (!(error instanceof SupplierError)) throw error;
      logSupplierFailure(error);
      throw problem(c, failure(502, "supplier_unavailable"));
    }
  })
  .put("/:checkoutId/components/:componentId/extras", async (c) => {
    const [key, { extras, returnTo }] = [idempotencyKey(c), await readBody(c, laterExtrasBody)];
    const { checkout, component } = await ownedComponent(c);
    const answer = await chooseLater(c.get("services"), checkout, component, extras, returnTo, key);
    if ("refused" in answer) throw problem(c, failure(answer.status, answer.refused));
    return c.json(answer, 200, { "cache-control": "private, no-store" });
  })
  .get("/:checkoutId/components/:componentId/flight-requests", async (c) => {
    const { checkout, component } = await ownedComponent(c);
    return c.json(await shownFlightRequests(c.get("services"), checkout, component), 200, { "cache-control": "private, no-store" });
  })
  .post("/:checkoutId/components/:componentId/flight-requests", async (c) => {
    const [key, body] = [idempotencyKey(c), await readBody(c, flightRequestBody)];
    const { checkout, component } = await ownedComponent(c);
    const refused = await askAirline(c.get("services"), checkout, component, body, key);
    if (refused) throw problem(c, failure(["flight_request_invalid", "flight_request_consent_required"].includes(refused) ? 400 : 409, refused));
    return c.json(await shownFlightRequests(c.get("services"), checkout, component), 200, { "cache-control": "private, no-store" });
  })
  .delete("/:checkoutId/components/:componentId/flight-requests/:requestId", async (c) => {
    const { checkout, component } = await ownedComponent(c);
    await withdrawFlightRequest(c.get("services"), component, pathId(c, "requestId"));
    return c.json(await shownFlightRequests(c.get("services"), checkout, component), 200, { "cache-control": "private, no-store" });
  })
  .get("/:checkoutId/components/:componentId/stay-change", async (c) => {
    const { checkout, component } = await ownedComponent(c);
    return c.json(await shownChange(c.get("services"), checkout, component), 200, { "cache-control": "private, no-store" });
  })
  // What the same hotel has for other dates or guests, beside what the booking is now and what cancelling it would cost.
  .get("/:checkoutId/components/:componentId/stay-change/rooms", async (c) => {
    const services = c.get("services");
    const { checkout, component } = await ownedComponent(c);
    const asked = stayChangeQuery.safeParse(c.req.query());
    if (!asked.success) throw problem(c, failure(400, "stay_change_invalid"));
    const refused = await whyNot(services, checkout, component);
    const pointOfSale = await marketForChanges(services);
    if (refused || !pointOfSale) throw problem(c, failure(409, refused ?? "stay_change_not_possible"));
    const { property, checkIn, checkOut } = stayDatesOf(checkout, component)!;
    const { total, transactionCurrency: currency } = currentRevision(checkout);
    let hotelId: string | null = null;
    try {
      hotelId = await bookedHotelId(services.suppliers, stayOf(component));
    } catch (error) {
      if (!(error instanceof SupplierError)) throw error;
      logSupplierFailure(error);
    }
    const quote = await service.quoteCancellation(services, checkout, component);
    if (!hotelId || "errorCode" in quote) throw problem(c, failure(502, "supplier_unavailable"));
    const rooms = await findRooms(c, hotelId, { ...asked.data, destination: property, requestedCurrency: currency, pointOfSale });
    return c.json({ now: { checkIn, checkOut, total, currency, cancellation: quote }, offers: rooms, occupancies: occupanciesOf(asked.data) }, 200, { "cache-control": "private, no-store" });
  })
  .get("/:checkoutId/components/:componentId/names", async (c) => {
    const { checkout, component } = await ownedComponent(c);
    return c.json(await shownNames(c.get("services"), checkout, component), 200, { "cache-control": "private, no-store" });
  })
  .post("/:checkoutId/components/:componentId/names", async (c) => {
    const [key, body] = [idempotencyKey(c), await readBody(c, guestNameBody)];
    const { checkout, component } = await ownedComponent(c);
    const refused = await changeName(c.get("services"), checkout, component, body, key);
    if (refused) throw problem(c, failure(refused === "guest_name_not_changeable" ? 409 : 400, refused));
    return c.json(await shownNames(c.get("services"), checkout, component), 200, { "cache-control": "private, no-store" });
  })
  .get("/:checkoutId/components/:componentId/service-desk", async (c) => {
    const { checkout, component } = await ownedComponent(c);
    return c.json(await shownServiceDesk(c.get("services"), checkout, component), 200, { "cache-control": "private, no-store" });
  })
  .post("/:checkoutId/components/:componentId/service-desk/contacts", async (c) => {
    idempotencyKey(c);
    const body = await readBody(c, deskContactBody);
    const { checkout, component } = await ownedComponent(c);
    const refused = await keepDeskContact(c.get("services"), checkout, component, body);
    if (refused) throw problem(c, failure(409, refused));
    return c.json(await shownServiceDesk(c.get("services"), checkout, component), 200, { "cache-control": "private, no-store" });
  })
  .get("/:checkoutId/components/:componentId/memberships", async (c) => {
    const { component } = await ownedComponent(c);
    const { db, payments } = c.get("services");
    const chosen = await choicesOf(db, payments.dataKeys, [component]);
    return c.json(chosen.map(({ componentId: _, ...choice }) => choice), 200, { "cache-control": "private, no-store" });
  })
  .get("/:checkoutId/components/:componentId/programmes", async (c) => {
    const { checkout, component } = await ownedComponent(c);
    return c.json(await programmesFor(c.get("services"), checkout, component), 200, { "cache-control": "private, no-store" });
  })
  .get("/:checkoutId/components/:componentId/receipt", async (c) => {
    const { checkout, component } = await ownedComponent(c);
    try {
      const file = await receiptOf(c.get("services"), checkout, component);
      if (!file) throw new Problem(404, "receipt_not_available", "Receipt not available");
      return c.body(new Uint8Array(file), 200, { "content-type": "application/pdf", "content-disposition": 'attachment; filename="receipt.pdf"', "cache-control": "private, no-store", "x-content-type-options": "nosniff" });
    } catch (error) {
      if (!(error instanceof SupplierError)) throw error;
      logSupplierFailure(error);
      throw problem(c, failure(502, "supplier_unavailable"));
    }
  })
  .get("/:checkoutId/components/:componentId/cancellation-quote", async (c) => {
    const { checkout, component } = await ownedComponent(c);
    const quote = await service.quoteCancellation(c.get("services"), checkout, component);
    if ("errorCode" in quote) throw problem(c, failure(502, quote.errorCode));
    return c.json(quote);
  })
  .post("/:checkoutId/components/:componentId/cancellation", async (c) => {
    const [key, body] = [idempotencyKey(c), await readBody(c, cancellationBody)];
    const { checkout, component } = await ownedComponent(c);
    return respond(c, await service.cancel(c.get("services"), checkout, component, body.acceptedRefundAmount ?? null, key));
  })
  .put("/:checkoutId/components/:componentId/cancellation-reminder", async (c) => {
    const { isOn } = await readBody(c, reminderBody);
    const { checkout, component } = await ownedComponent(c);
    const { db, now } = c.get("services");
    if (!await setDeadlineReminder(db, now(), checkout, component, isOn)) throw problem(c, failure(409, "reminder_not_possible"));
    return c.json(worded(toResponse(checkout), c.req.raw.headers));
  });

export const staffBookingRoutes = new Hono<AppEnv>()
  .use("/bookings/*", requireRole("support-agent"))
  .use("/problem-cases", requireRole("support-agent"))
  .get("/bookings", async (c) => {
    const query = c.req.query("query") ?? "";
    if (query.length > 200) throw new Problem(400, "booking_query_invalid", "Bad Request");
    return c.json(await findBookings(c.get("services").db, query.trim()));
  })
  .get("/bookings/:checkoutId", async (c) => {
    const booking = await getBooking(c.get("services").db, pathId(c, "checkoutId"));
    if (!booking) throw new Problem(404, "booking_not_found", "Not Found");
    console.info(JSON.stringify({ message: "staff member viewed booking", subject: signedIn(c).subject, checkoutId: booking.checkoutId }));
    return c.json(booking);
  })
  .get("/problem-cases", async (c) => c.json(await listProblemCases(c.get("services").db, { isResolved: c.req.query("view") === "resolved" })));
