<!-- markdownlint-disable MD013 -->

# Duffel Integration

## Status

On 2026-12-28 the flight adapter ran against Duffel's test API through the local stack: search, order, and cancellation with a refund, for one adult on a one-way flight with Duffel's test airline (ZZ).

That run showed two rules that the adapter now follows:

- Duffel accepts only `m` or `f` for gender. A traveller with X is told so before payment (`passenger_gender_unsupported`), not after.
- Duffel requires a title. If none was given, the adapter sends `mr` or `ms` to match the gender.

On 2026-12-31 more journeys ran against the test API, through the adapter's own code:

| Journey | Result |
| --- | --- |
| Return trip; connecting flight | Booked, read back and cancelled. |
| Two adults; a 14-year-old sold as an adult | Booked and read back. |
| Child born in 2019, although the search sends no age | Booked and read back. |
| Two adults, a child and two infants, return | Booked. Each infant was linked to an adult. |
| American Airlines, British Airways and Iberia sandboxes | Booked and read back; American and Iberia were also cancelled. Iberia included a child and an infant. |
| Price change between search and payment | The final price check returned the new price, and the order was made at that price. In checkout, the customer has to accept it first. |
| Offer no longer available | Stopped at the final price check (`offer_no_longer_available`). |
| Balance too low | Ends as not booked (`supplier_declined_booking`). |
| Airline error while ordering (HTTP 502) | Ends as outcome unknown, because the airline may have booked it. |
| Search times out; no flights | Reported as unavailable; an empty list. |
| Refund as airline credit | Was offered as a refund of money. Such a cancellation now goes to staff. |
| Second order from one search | Duffel refuses it (`offer_request_already_booked`). We now refuse it before payment (`flight_search_already_used`). |
| Order made, but its answer lost | Found by its offer ID and our reference, and confirmed. |

These runs did not go through the app or our database. Duffel takes one order from each search, so the first order we send claims its search. The claim is lifted when the order was certainly not made.

When an order's answer is lost, the adapter looks the order up straight away. If it is not there yet, the outcome is unknown and a problem case opens. A background job then looks again within a minute, and every 15 minutes after that, for 12 hours; an order that turns up is confirmed, its case is closed and the customer is told. If staff have closed the case by then, nothing is confirmed: a new case, "Order found after case closed", gives the order's reference. After 12 hours, staff settle it. An attempt that resumes after a crash only looks for the order and never sends a second one.

An order refused with HTTP 429 or 503 was not made and ends as not booked (`supplier_busy`).

The late-answer routes (HTTP 200 and 202) are for card payments only, so they were not triggered.

It is disabled by default for the initial launch. Duffel inventory is not exposed in customer search and cannot be booked in production until the activation gates below are satisfied. `SELL_DUFFEL_FLIGHTS` in `server/wrangler.jsonc` turns its flights on in search, where staff have not [switched them off](../operations/suppliers.md). While it is `false`, bookings already made with Duffel can still be checked and cancelled.

A Duffel booking takes no payment from the customer: the order is paid from our Duffel balance. Each payment records whether money was collected (`is_collected`), so a declined Duffel order ends as not booked, with nothing to refund.

## Integration Boundary

Duffel is implemented behind the same platform-owned supplier, payment and settlement contracts as other providers. Its credentials and provider objects remain server-side. A runtime provider configuration controls activation so enabling Duffel later does not require a new public API or a redesign of trips, travellers, bookings or payments.

Development, sandbox and internal discovery may exercise Duffel independently of customer-facing activation. Search capability alone is not sufficient to enable the provider: any offer shown to a customer must have an approved and operational booking, payment, refund and support route.

## Initial Decision

Duffel is not enabled out of the box. The initial product does not assume that it has the working capital required to pre-fund Duffel Balance while waiting for customer payments collected through Stripe to settle.

Duffel's customer-card route could remove that pre-funding requirement, but production use requires Duffel approval and must be proven for the relevant product, supplier and market. Duffel Payments is not an initial dependency because its Payment Intents documentation stated on 2026-07-28 that it was not accepting new customers.

## Activation Gates

Duffel customer search and booking may be enabled together only when all applicable gates are satisfied:

- Production account access and commercial terms are approved.
- A supported settlement route is confirmed for the offers that will be exposed.
- Either Duffel customer-card payment is approved for production or a funded Duffel Balance operating model is approved.
- Any Duffel Balance model has an agreed working-capital buffer, top-up thresholds, lead-time monitoring and low-balance controls.
- Customer collection, supplier settlement, booking failure, cancellation, refund, dispute and reconciliation procedures are tested end to end.
- Merchant-of-record, statement descriptor, markup, fees, tax and customer-support responsibilities are documented.
- Monitoring can prevent customer-visible offers when their required payment or settlement route is unavailable.

## Official References Reviewed

- [Paying with customer cards](https://duffel.com/docs/guides/paying-with-customer-cards)
- [Collecting and making payments](https://duffel.com/guides/collecting-payments-from-your-customers)
- [Payment Intents](https://duffel.com/docs/api/payment-intents)

## Related Documents

- [ADR-0007](../adr/accepted/ADR-0007-payment-data-and-pci-scope-minimisation.md)
- [Payments and Pricing](../product/payments-and-pricing.md)
- [Supplier Integration Principles](supplier-integration-principles.md)
