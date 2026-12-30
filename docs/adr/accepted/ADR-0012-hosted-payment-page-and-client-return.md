---
adr_id: ADR-0012
title: Hosted Payment Page and Client Return
status: accepted
date_proposed: 2026-12-01
date_accepted: 2026-12-01
date_rejected: null
date_superseded: null
superseded_by: null
supersedes: []
decision_owners:
  - Product
  - Architecture
related_issues:
  - OI-0002
  - OI-0005
  - OI-0006
related_adrs:
  - ADR-0002
  - ADR-0007
  - ADR-0011
related_plans: []
related_docs:
  - docs/applications/client-strategy.md
  - docs/security/payment-and-pci-scope.md
  - docs/integrations/liteapi-nuitee-connect.md
  - docs/evidence/liteapi/OI-0006-payment-sdk-pci-scope.md
---

<!-- markdownlint-disable MD013 MD025 -->

# ADR-0012 — Hosted Payment Page and Client Return

## Status

Accepted on 2026-12-01.

The web return hostname in decision 2 is replaced by [ADR-0013](ADR-0013-public-domain-allocation.md): it is now `app.readytogo.travel`. The rest of this ADR is unchanged.

### Implementation notes (2026-12-28)

Built and proven against the Nuitee sandbox with a test card, for a hotel and a flight.

- The API host serves the page at `/pay/{token}`. The production hostname is still open.
- `v3.0` `book` accepts `payment.method: "TRANSACTION_ID"` for both products.
- The API reads the payment from Nuitee's payment provider and compares status, amount and currency before it books. This check matters: the sandbox accepted a flight booking whose payment had not been made.
- A background task in the API finishes payments when the browser never returns.
- Customers of the web app return to `/bookings/{checkoutId}` on its address (2026-12-30). The page is in the customer's language.
- Still open: Apple Pay and Google Pay on our domain, the length of the payment hold, and the PCI and merchant-of-record evidence.

## Context

[ADR-0011](ADR-0011-flutter-customer-client-and-blazor-admin.md) made the customer app a single Flutter codebase for web, iOS and Android. Its payment clause (decision 5) had Flutter web host the provider component behind a browser-interoperability boundary, and mobile use a system-browser or provider-hosted flow.

LiteAPI/Nuitee Connect "User Payment" works as follows:

- Prebook with `usePaymentSdk: true` returns `secretKey`, `transactionId` and `prebookId`.
- `secretKey` is a Stripe PaymentIntent client secret on LiteAPI's Stripe platform.
- The payment form is LiteAPI's browser JavaScript SDK (`liteAPIPayment.js`), or LiteAPI-approved Stripe Elements on LiteAPI's platform. Both render into a DOM element and redirect to a `returnUrl` when payment completes.
- Booking is finalised by calling `book` with `payment.method: "TRANSACTION_ID"`.

LiteAPI publishes no Dart, Flutter or native mobile payment SDK. Its documented mobile payment page returns 404.

The customer app holds only static assets. The .NET API holds every supplier key and secret and performs every supplier call.

## Decision Drivers

- One payment implementation for web, iOS and Android.
- Apple Pay and Google Pay must be available to customers. Wallets are unreliable or unsupported in embedded mobile WebViews.
- Card and wallet data stay outside platform-controlled UI and backend, as [ADR-0007](ADR-0007-payment-data-and-pci-scope-minimisation.md) requires.
- The client never decides that a payment or booking succeeded. The API is authoritative.
- Mounting browser payment scripts inside a Flutter web canvas app is fragile.

## Options Considered

### Option A — Dedicated hosted payment page with callback to the client

Serve a dedicated payment web page on a readytogo-controlled HTTPS origin. Every client navigates to it, and it returns to the client through a callback URL.

### Option B — Payment component embedded in each client

On Flutter web, mount the LiteAPI SDK inside the app through JavaScript interop. On mobile, show the same page inside an embedded WebView.

This option was not chosen. It needs two integrations, makes wallets unreliable on mobile, and puts an embedded WebView in front of card entry, which [OI-0006](../../issues/open/OI-0006-mobile-payment-and-pci-scope.md) prohibits without explicit approval.

### Option C — Native Stripe SDK confirming the LiteAPI PaymentIntent

Use `flutter_stripe` PaymentSheet with LiteAPI's publishable key and the prebook `secretKey`.

This option was not chosen. LiteAPI does not document or support it, and it would depend on the details of LiteAPI's Stripe account configuration.

## Recommendation

Option A.

## Decision

1. **Dedicated payment page.**
   - Customer payment happens on a dedicated web page served on a readytogo-controlled HTTPS origin. The hostname is fixed during implementation.
   - The page is not part of the Flutter app.
   - The page loads LiteAPI's payment SDK, or the LiteAPI-approved Stripe Elements route under the conditions already recorded for OI-0006.
   - The page gets the prebook `secretKey` from the server, keyed by an opaque, short-lived checkout identifier.
   - Payment URLs never carry `secretKey`, supplier keys or payment data.
2. **Web client.** Flutter web navigates the whole browser window to the payment page. After payment, the browser is redirected back to a customer-app route on `app.readytogotravel.co`.
3. **Mobile clients.**
   - iOS and Android open the payment page in an in-app browser tab: SFSafariViewController on iOS, Chrome Custom Tabs on Android.
   - The page returns to the app through a universal link (iOS) or verified App Link (Android).
   - Embedded WebViews are not used for payment.
4. **API-owned return and booking.**
   - The SDK `returnUrl` points at the .NET API, not at a client.
   - The API recovers the checkout, calls LiteAPI `book` with `prebookId` and `transactionId`, records the outcome, then redirects to the client callback with only the checkout identifier and a coarse status.
   - The client treats the callback only as a signal to refresh. It reads checkout status, booking and receipt from the API.
5. **Polling fallback.**
   - The API exposes a read-only checkout status endpoint.
   - Clients poll it briefly when the payment view closes without a callback, and when the app resumes with a checkout still open.
   - Polling never triggers booking.
6. **Supplier API version.** Use the LiteAPI `v3.0` `book` endpoint, the same version as prebook. One LiteAPI docs page shows `v2.0` for the user-payment `book` call; treat that as an outdated example.
7. **Keys and secrets.** Only the API holds LiteAPI keys, as [ADR-0002](ADR-0002-platform-api-and-supplier-boundary.md) already requires. The customer app ships no supplier credentials.

This replaces decision 5 of ADR-0011 for both web and mobile. The rest of ADR-0011 is unchanged.

## Consequences

### Positive

- One payment page and one return flow serve web, iOS and Android.
- Apple Pay and Google Pay can work, because the page runs in a full browser context.
- The Flutter app contains no payment SDK, provider script or card-entry UI, which keeps the client out of the payment data path.
- Booking completion happens on the server, so a lost or replayed client callback cannot create or confirm a booking.

### Negative

- A separate payment page has to be built, deployed and secured: script controls, CSP and no session replay or telemetry on payment fields.
- Universal link and App Link association files and app entitlements must be maintained.
- Leaving the app for a browser tab is a visible context switch on mobile.

### Risks

- **Wallet availability on the payment page.** The PaymentIntent lives on LiteAPI's Stripe account. Apple Pay on our domain may need that account to register our domain.
- **Paid but not booked.** If the `returnUrl` is never reached, the customer has paid but no `book` call is made. A recovery path must complete or release these before LiteAPI's hold expires.
- **Abandonment and duplicate returns.** Repeated callbacks or a closed tab must be idempotent and recoverable.

## Dependencies

These are deferred until implementation. They don't block the decision:

- Confirm with LiteAPI whether Apple Pay and Google Pay are supported on a partner-hosted domain, and what domain registration is needed.
- Choose the recovery mechanism for paid-but-unbooked checkouts. It depends on transaction status queries or payment events, see [OI-0005](../../issues/open/OI-0005-liteapi-webhook-coverage.md).
- Confirm the unfinalised payment hold window. The LiteAPI docs say 1 hour on one page and 1–2 business days on another.
- Confirm that `v3.0` `book` accepts `payment.method: "TRANSACTION_ID"`.
- Fix the payment-page hostname and hosting surface.
- The PCI scope and merchant-of-record evidence already tracked in [OI-0006](../../issues/open/OI-0006-mobile-payment-and-pci-scope.md) and [OI-0002](../../issues/open/OI-0002-liteapi-commercial-and-merchant-of-record.md).

## Related Documents

- [ADR-0011 — Flutter Customer Client and Blazor Admin](ADR-0011-flutter-customer-client-and-blazor-admin.md)
- [ADR-0007 — Payment Data and PCI Scope Minimisation](ADR-0007-payment-data-and-pci-scope-minimisation.md)
- [OI-0006 — Select Web and Mobile Payment Integration and Confirm PCI Scope](../../issues/open/OI-0006-mobile-payment-and-pci-scope.md)
- [Payment SDK and PCI Scope Evidence](../../evidence/liteapi/OI-0006-payment-sdk-pci-scope.md)
- [Client Strategy](../../applications/client-strategy.md)
- [Payment and PCI Scope](../../security/payment-and-pci-scope.md)
- [LiteAPI/Nuitee Connect Integration](../../integrations/liteapi-nuitee-connect.md)
